'use strict';

// The shared, DOM-free pool-config presenters both the desktop Defaults page and the phone More page render.
//
// The module is loaded the way the sibling public/js shared modules are: require()d directly (it is a
// classic script with a module.exports tail). The functions under test are pure over snapshot data —
// no DOM, no fetch, no clock.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const shared = require('../public/js/pool-config-shared.js');
const registry = require('../lib/pool-config-registry.js');

// A real escaper, exactly as the desktop (escHtml) and the phone (esc) render one.
function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

// A hub snapshot: self + 2 members. box-a is unreachable (no registers), box-b carries a chat
// override; the hub's own background register is unservable with pin_not_servable.
const HUB_SNAPSHOT = {
  instanceId: 'hub',
  isHub: true,
  registers: [
    {
      key: 'memda.model_default.chat', value: { routeMode: 'pinned', identityId: 'id-hub-chat', modelRegistryId: 'hub-chat' },
      rev: 5, origin_instance_id: 'hub', override: 0, override_value: null, status: 'served', status_code: '', status_detail: '', updated_at: 'x',
    },
    {
      key: 'memda.model_default.background', value: { routeMode: 'pinned', identityId: 'id-hub-bg', modelRegistryId: 'hub-bg' },
      rev: 5, origin_instance_id: 'hub', override: 0, override_value: null, status: 'unservable', status_code: 'pin_not_servable',
      status_detail: 'no provider row on this machine', updated_at: 'x',
    },
    {
      key: 'memda.delegate_default.claude', value: { lane: 'default', model: 'hub-claude', route_id: 'route-1', display: 'Hub Claude', effort: 'high' },
      rev: 4, origin_instance_id: 'hub', override: 0, override_value: null, status: 'served', status_code: '', status_detail: '', updated_at: 'x',
    },
  ],
  members: [
    { instanceId: 'box-a', displayName: 'box-a', reachable: false, readAt: 0, registers: [], roleServing: [] },
    {
      instanceId: 'box-b', displayName: 'box-b', reachable: true, readAt: 10, roleServing: [],
      registers: [
        {
          key: 'memda.model_default.chat', value: { routeMode: 'pinned', identityId: 'id-b-chat', modelRegistryId: 'pool-chat' },
          rev: 8, origin_instance_id: 'box-b', override: 1,
          override_value: { routeMode: 'pinned', identityId: 'id-b-chat', modelRegistryId: 'box-b-chat' },
          status: 'override', status_code: '', status_detail: '', updated_at: 'x',
        },
        {
          key: 'memda.model_default.background', value: { routeMode: 'pinned', identityId: 'id-b-bg', modelRegistryId: 'hub-bg' },
          rev: 7, origin_instance_id: 'box-b', override: 0, override_value: null, status: 'served', status_code: '', status_detail: '', updated_at: 'x',
        },
        {
          key: 'memda.delegate_default.claude', value: { model: 'hub-claude', route_id: 'route-1' },
          rev: 6, origin_instance_id: 'box-b', override: 0, override_value: null, status: 'served', status_code: '', status_detail: '', updated_at: 'x',
        },
      ],
    },
  ],
};

test('the embedded key order matches lib/pool-config-registry.js', () => {
  assert.deepEqual(shared.POOL_CONFIG_ORDER, registry.poolKeys().map((entry) => entry.key));
});

test('the judge role default renders with the "Judge" label, in the model group', () => {
  assert.equal(shared.poolConfigLabel('memda.model_default.judge'), 'Judge');
  assert.equal(shared.poolConfigGroup('memda.model_default.judge'), 'model');
  const snapshot = {
    instanceId: 'hub',
    isHub: false,
    registers: [
      {
        key: 'memda.model_default.background', value: { routeMode: 'pinned', identityId: 'id-bg', modelRegistryId: 'hub-bg' },
        rev: 2, origin_instance_id: 'hub', override: 0, override_value: null, status: 'served', status_code: '', status_detail: '', updated_at: 'x',
      },
      {
        key: 'memda.model_default.judge', value: { routeMode: 'pinned', identityId: 'id-judge', modelRegistryId: 'hub-judge' },
        rev: 2, origin_instance_id: 'hub', override: 0, override_value: null, status: 'served', status_code: '', status_detail: '', updated_at: 'x',
      },
    ],
  };
  const rows = shared.poolConfigRows(snapshot);
  // Registry order, not snapshot order: background precedes judge.
  assert.deepEqual(rows.map((r) => r.key), ['memda.model_default.background', 'memda.model_default.judge']);
  assert.deepEqual(rows.map((r) => r.label), ['Background', 'Judge']);
  assert.match(shared.poolConfigRowsHtml(rows, { escape: escapeHtml }), /Judge: hub-judge \(pool\)/);
});

test('a hub snapshot orders model defaults first, then delegate defaults, then the rest', () => {
  const rows = shared.poolConfigRows(HUB_SNAPSHOT);
  assert.deepEqual(rows.map((r) => r.key), [
    'memda.model_default.chat',
    'memda.model_default.background',
    'memda.delegate_default.claude',
  ]);
  assert.deepEqual(rows.map((r) => r.group), ['model', 'model', 'delegate']);
  assert.deepEqual(rows.map((r) => r.label), ['Chat', 'Background', 'Claude']);
});

test('each machine row carries the exact state/display/code for the hub snapshot', () => {
  const rows = shared.poolConfigRows(HUB_SNAPSHOT);
  const chat = rows.find((r) => r.key === 'memda.model_default.chat');
  assert.equal(chat.poolDisplay, 'hub-chat');
  assert.equal(chat.machines.length, 3);

  // self — served, no override, the pool value is its value.
  assert.deepEqual(chat.machines[0], {
    instanceId: 'hub', name: 'This machine', self: true, reachable: true, readAt: 0, state: 'served',
    display: 'hub-chat', code: '', detail: '', override: false, overrideValue: null, overrideDisplay: '',
  });
  // box-a — unreachable and with no registers for the key => unknown.
  assert.equal(chat.machines[1].name, 'box-a');
  assert.equal(chat.machines[1].self, false);
  assert.equal(chat.machines[1].reachable, false);
  assert.equal(chat.machines[1].state, 'unknown');
  assert.equal(chat.machines[1].display, '');
  assert.equal(chat.machines[1].override, false);
  // box-b — the machine's own override wins.
  assert.equal(chat.machines[2].name, 'box-b');
  assert.equal(chat.machines[2].state, 'override');
  assert.equal(chat.machines[2].display, 'box-b-chat');
  assert.equal(chat.machines[2].overrideDisplay, 'box-b-chat');
  assert.equal(chat.machines[2].override, true);

  // The hub's own unservable register names the writer's code verbatim.
  const background = rows.find((r) => r.key === 'memda.model_default.background');
  assert.equal(background.machines[0].state, 'unservable');
  assert.equal(background.machines[0].code, 'pin_not_servable');
  assert.equal(background.machines[0].detail, 'no provider row on this machine');
  assert.equal(background.machines[1].state, 'unknown');
  assert.equal(background.machines[2].state, 'served');

  // A delegate value renders the model/route field it carries.
  const claude = rows.find((r) => r.key === 'memda.delegate_default.claude');
  assert.equal(claude.poolDisplay, 'hub-claude');
  assert.equal(claude.machines[0].display, 'hub-claude');
});

test('poolConfigValueDisplay: role ids, delegate fields, and truncated compact JSON', () => {
  assert.equal(shared.poolConfigValueDisplay('memda.model_default.chat', null), 'unset');
  assert.equal(shared.poolConfigValueDisplay('memda.model_default.chat', { modelRegistryId: 'm1' }), 'm1');
  assert.equal(shared.poolConfigValueDisplay('memda.delegate_default.codex', { model: 'gpt-x', route_id: 'r' }), 'gpt-x');
  assert.equal(shared.poolConfigValueDisplay('ctm.ui_theme_mode', 'dark'), 'dark');
  const long = shared.poolConfigValueDisplay('ctm.staffing_defaults', { a: 'x'.repeat(200) });
  assert.equal(long.length, shared.POOL_CONFIG_JSON_MAX);
});

test('poolConfigOverrideChoices includes the seeded value and de-duplicates', () => {
  const snapshot = {
    instanceId: 'hub',
    isHub: true,
    registers: [{
      key: 'memda.model_default.chat', value: { routeMode: 'pinned', identityId: 'x', modelRegistryId: 'pool-chat' },
      rev: 3, origin_instance_id: 'hub', override: 0, override_value: null, status: 'served', status_code: '', status_detail: '', updated_at: 'x',
    }],
    members: [
      // Override value identical to the pool value -> collapses to one choice.
      {
        instanceId: 'box-a', displayName: 'box-a', reachable: true, roleServing: [], registers: [{
          key: 'memda.model_default.chat', value: { routeMode: 'pinned', identityId: 'x', modelRegistryId: 'pool-chat' },
          rev: 4, origin_instance_id: 'box-a', override: 1,
          override_value: { routeMode: 'pinned', identityId: 'x', modelRegistryId: 'pool-chat' },
          status: 'override', status_code: '', status_detail: '', updated_at: 'x',
        }],
      },
      // A seed replacement names a third value.
      {
        instanceId: 'box-b', displayName: 'box-b', reachable: true, roleServing: [], registers: [{
          key: 'memda.model_default.chat', value: { routeMode: 'pinned', identityId: 'x', modelRegistryId: 'pool-chat' },
          rev: 2, origin_instance_id: 'box-b', override: 0, override_value: null, status: 'served', status_code: '',
          status_detail: 'seeded: replaced {"identityId":null,"modelRegistryId":"seeded-model","routeMode":"pinned"}', updated_at: 'x',
        }],
      },
      // A truncated / malformed dump is skipped, never thrown on.
      {
        instanceId: 'box-c', displayName: 'box-c', reachable: true, roleServing: [], registers: [{
          key: 'memda.model_default.chat', value: { routeMode: 'pinned', identityId: 'x', modelRegistryId: 'pool-chat' },
          rev: 1, origin_instance_id: 'box-c', override: 0, override_value: null, status: 'served', status_code: '',
          status_detail: 'seeded: replaced {not json', updated_at: 'x',
        }],
      },
    ],
  };
  const row = shared.poolConfigRows(snapshot).find((r) => r.key === 'memda.model_default.chat');
  const choices = shared.poolConfigOverrideChoices(row);
  assert.equal(choices.length, 2, 'pool + one seeded value; the duplicate override collapses and the bad dump is skipped');
  assert.equal(choices[0].display, 'pool-chat');
  assert.deepEqual(choices[1].value, { identityId: null, modelRegistryId: 'seeded-model', routeMode: 'pinned' });
  assert.equal(choices[1].display, 'seeded-model');
});

test('poolConfigRowsHtml escapes a status_detail and emits one action per machine row', () => {
  const snapshot = {
    instanceId: 'hub',
    isHub: true,
    registers: [{
      key: 'memda.model_default.chat', value: { routeMode: 'pinned', identityId: 'x', modelRegistryId: 'hub-chat' },
      rev: 3, origin_instance_id: 'hub', override: 0, override_value: null, status: 'unservable', status_code: 'pin_not_servable',
      status_detail: '<script>alert(1)</script>', updated_at: 'x',
    }],
    members: [
      {
        instanceId: 'box-a', displayName: 'box-a', reachable: true, roleServing: [], registers: [{
          key: 'memda.model_default.chat', value: { routeMode: 'pinned', identityId: 'x', modelRegistryId: 'hub-chat' },
          rev: 4, origin_instance_id: 'box-a', override: 1,
          override_value: { routeMode: 'pinned', identityId: 'y', modelRegistryId: 'box-a-chat' },
          status: 'override', status_code: '', status_detail: '', updated_at: 'x',
        }],
      },
      {
        instanceId: 'box-b', displayName: 'box-b', reachable: true, roleServing: [], registers: [{
          key: 'memda.model_default.chat', value: { routeMode: 'pinned', identityId: 'x', modelRegistryId: 'hub-chat' },
          rev: 2, origin_instance_id: 'box-b', override: 0, override_value: null, status: 'served', status_code: '', status_detail: '', updated_at: 'x',
        }],
      },
    ],
  };
  const rows = shared.poolConfigRows(snapshot);
  const html = shared.poolConfigRowsHtml(rows, { escape: escapeHtml });

  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /unservable: pin_not_servable — &lt;script&gt;/);
  assert.match(html, /data-pool-unservable/);
  assert.match(html, /data-pool-key="memda\.model_default\.chat"/);
  assert.match(html, /data-pool-instance="box-a"/);

  // One "Keep a different value" per NON-override machine row (self + box-b), one "Use pool value"
  // per override row (box-a).
  assert.equal((html.match(/Keep a different value on this machine/g) || []).length, 2);
  assert.equal((html.match(/Use pool value/g) || []).length, 1);
  assert.equal((html.match(/data-pool-action="set"/g) || []).length, 2);
  assert.equal((html.match(/data-pool-action="clear"/g) || []).length, 1);
  assert.equal((html.match(/data-pool-action="apply"/g) || []).length, 2);
  // The pool header line names the pool value, not the override.
  assert.match(html, /Chat: hub-chat \(pool\)/);
});

test('a non-hub snapshot (no members) renders only the self row', () => {
  const snapshot = {
    instanceId: 'box-solo',
    isHub: false,
    registers: [{
      key: 'memda.model_default.chat', value: { routeMode: 'pinned', identityId: 'x', modelRegistryId: 'solo-chat' },
      rev: 3, origin_instance_id: 'box-solo', override: 0, override_value: null, status: 'served', status_code: '', status_detail: '', updated_at: 'x',
    }],
  };
  const rows = shared.poolConfigRows(snapshot);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].machines.length, 1);
  assert.equal(rows[0].machines[0].self, true);
  assert.equal(rows[0].machines[0].name, 'This machine');
  assert.equal(rows[0].machines[0].state, 'served');

  const html = shared.poolConfigRowsHtml(rows, { escape: escapeHtml });
  assert.equal((html.match(/This machine/g) || []).length, 1);
  assert.equal((html.match(/data-pool-action="set"/g) || []).length, 1);
  assert.equal((html.match(/data-pool-action="clear"/g) || []).length, 0);
});

test('poolConfigRows tolerates an empty snapshot', () => {
  assert.deepEqual(shared.poolConfigRows(null), []);
  assert.deepEqual(shared.poolConfigRows({}), []);
  assert.equal(shared.poolConfigRowsHtml([], { escape: escapeHtml }), '');
});

test('the module path constant is stable', () => {
  assert.equal(path.basename(require.resolve('../public/js/pool-config-shared.js')), 'pool-config-shared.js');
});

// ── the grouped section ─────────────────
const section = require('../public/js/machines-shared-config-section.js');
const fs = require('node:fs');

// The exact key-family mapping. A key family the mapping does not name falls to "Other shared settings".
test('poolConfigGroupOf: the key families map to the four groups', () => {
  assert.equal(shared.poolConfigGroupOf('memda.model_default.chat'), 'model');
  assert.equal(shared.poolConfigGroupOf('memda.model_default.judge'), 'model');
  assert.equal(shared.poolConfigGroupOf('memda.delegate_default.codex'), 'model');
  assert.equal(shared.poolConfigGroupOf('ctm.approval_blocklist_enabled'), 'approvals');
  assert.equal(shared.poolConfigGroupOf('ctm.auto_approval_verifier_enabled'), 'approvals');
  assert.equal(shared.poolConfigGroupOf('ctm.prompt_intent_classifier_enabled'), 'approvals');
  assert.equal(shared.poolConfigGroupOf('ctm.program_lane_suggestion'), 'approvals');
  assert.equal(shared.poolConfigGroupOf('ctm.staffing_defaults'), 'approvals');
  assert.equal(shared.poolConfigGroupOf('ctm.ui_theme_mode'), 'appearance');
  assert.equal(shared.poolConfigGroupOf('ctm.ui_notify_prefs'), 'appearance');
  assert.equal(shared.poolConfigGroupOf('ctm.editor_theme'), 'appearance');
  assert.equal(shared.poolConfigGroupOf('ctm.backup_retention_days'), 'other');
  assert.equal(shared.poolConfigGroupOf('pool.share.google'), 'other');
  // A missing / non-string key is still a group, never a throw.
  assert.equal(shared.poolConfigGroupOf(''), 'other');
  assert.equal(shared.poolConfigGroupOf(null), 'other');
  assert.equal(shared.poolConfigGroupOf(undefined), 'other');
  // Every registry key lands in exactly one group and the group order is the drawing order.
  const seen = new Set(registry.poolKeys().map((entry) => shared.poolConfigGroupOf(entry.key)));
  for (const id of seen) assert.ok(shared.POOL_CONFIG_GROUP_ORDER.includes(id), `${id} is not in the group order`);
  assert.deepEqual(shared.POOL_CONFIG_GROUP_ORDER, ['model', 'approvals', 'appearance', 'other']);
});

// A snapshot whose keys span all four groups, with a member override in the appearance group.
const GROUPS_SNAPSHOT = {
  instanceId: 'hub',
  isHub: true,
  registers: [
    {
      key: 'memda.model_default.chat', value: { routeMode: 'pinned', identityId: 'x', modelRegistryId: 'hub-chat' },
      rev: 3, origin_instance_id: 'hub', override: 0, override_value: null, status: 'served', status_code: '', status_detail: '', updated_at: 'x',
    },
    {
      key: 'ctm.approval_blocklist_enabled', value: true,
      rev: 2, origin_instance_id: 'hub', override: 0, override_value: null, status: 'served', status_code: '', status_detail: '', updated_at: 'x',
    },
    {
      key: 'ctm.ui_theme_mode', value: 'dark',
      rev: 2, origin_instance_id: 'hub', override: 0, override_value: null, status: 'served', status_code: '', status_detail: '', updated_at: 'x',
    },
    {
      key: 'ctm.backup_retention_days', value: 30,
      rev: 2, origin_instance_id: 'hub', override: 0, override_value: null, status: 'served', status_code: '', status_detail: '', updated_at: 'x',
    },
  ],
  members: [
    {
      instanceId: 'box-a', displayName: 'machine-b', reachable: true, readAt: 1, roleServing: [],
      registers: [{
        key: 'ctm.ui_theme_mode', value: 'light',
        rev: 4, origin_instance_id: 'box-a', override: 1, override_value: 'light', status: 'override', status_code: '', status_detail: '', updated_at: 'x',
      }],
    },
  ],
};

const CRED_STATUS = {
  groups: [
    {
      groupId: 'google', label: 'Google accounts', shared: true,
      items: [{ itemKey: 'google:owner@example.com', label: 'owner@example.com' }],
      machines: [
        { instanceId: 'hub', displayName: 'Hub machine', state: 'own_account', code: '', detail: '' },
        { instanceId: 'box-b', displayName: 'machine-b', state: 'using_shared', code: '', detail: '' },
        { instanceId: 'box-c', displayName: 'machine-c', state: 'cant_use', code: 'member_too_old', detail: '' },
      ],
    },
    {
      groupId: 'ai_keys', label: 'AI provider keys', shared: false,
      items: [{ itemKey: 'ai_keys:portkey', label: 'Portkey' }, { itemKey: 'ai_keys:zai', label: 'Z.ai' }],
      machines: [{ instanceId: 'hub', displayName: 'Hub machine', state: 'own_account', code: '', detail: '' }],
    },
  ],
  machineOnly: [
    { instanceId: 'hub', provider: 'claude_cli', state: 'signed_in', code: 'signed_in' },
    { instanceId: 'hub', provider: 'codex', state: 'signed_in', code: 'signed_in' },
    { instanceId: 'hub', provider: 'github', state: 'signed_out', code: 'signed_out' },
    { instanceId: 'hub', provider: 'slack', state: 'signed_in', code: 'signed_in' },
    { instanceId: 'hub', provider: 'imessage', state: 'signed_in', code: 'signed_in' },
    { instanceId: 'box-b', provider: 'claude_cli', state: 'signed_in', code: 'signed_in' },
    { instanceId: 'box-b', provider: 'codex', state: 'signed_in', code: 'signed_in' },
    { instanceId: 'box-b', provider: 'github', state: 'signed_out', code: 'not_available' },
  ],
};

test('the section renders GROUPS, never one row per key', () => {
  const rows = shared.poolConfigRows(GROUPS_SNAPSHOT);
  const html = shared.poolConfigGroupsHtml(rows, { escape: escapeHtml });
  // Exactly the four groups, each a collapsed/expanded <details>, in POOL_CONFIG_GROUP_ORDER.
  assert.equal((html.match(/class="pool-config-group"/g) || []).length, 4);
  assert.deepEqual(
    (html.match(/data-pool-group="([a-z]+)"/g) || []).map((m) => m.slice('data-pool-group="'.length, -1)),
    ['model', 'approvals', 'appearance', 'other'],
  );
  assert.match(html, /AI model choices/);
  assert.match(html, /Approvals &amp; programs/);
  assert.match(html, /Appearance &amp; notifications/);
  assert.match(html, /Other shared settings/);
  // "N/M using it": hub + box-a are two machines; box-a overrode the appearance key, so that group
  // is 1/2 and the other three are 2/2.
  assert.equal((html.match(/2\/2 using it/g) || []).length, 3);
  assert.equal((html.match(/1\/2 using it/g) || []).length, 1);
  assert.match(html, /machine-b own value: light/);
  // "Other" is the one collapsed group (its contents are uninteresting), the other three open.
  assert.equal((html.match(/data-pool-group="[a-z]+" open/g) || []).length, 3);
  // No per-item control anywhere in the config groups.
  assert.equal((html.match(/<input/g) || []).length, 0);
});

test('poolCredentialGroupHtml: ONE switch per group, item names as text, state chips', () => {
  const html = CRED_STATUS.groups.map((g) => shared.poolCredentialGroupHtml(g, { escape: escapeHtml })).join('');
  // Exactly ONE checkbox per credential group, named by its group id — never one per item.
  assert.equal((html.match(/<input type="checkbox"/g) || []).length, 2);
  assert.match(html, /<input type="checkbox" data-pool-share="google" checked>/);
  assert.match(html, /<input type="checkbox" data-pool-share="ai_keys">/);
  assert.doesNotMatch(html, /data-pool-action/);
  // Items are text only.
  assert.match(html, /owner@example\.com/);
  assert.match(html, /Portkey, Z\.ai/);
  assert.equal((html.match(/<input type="checkbox" data-pool-share="[^"]+"[^>]*> Share<\/label>/g) || []).length, 2);
  // State words, one chip per machine.
  assert.match(html, /Hub machine: own account/);
  assert.match(html, /machine-b: using shared/);
  // The refusal CODE is never printed raw — it reads the owner's words.
  assert.match(html, /machine-c: can't use: app is too old/);
  assert.match(html, /data-pool-cred-group="google"/);
  assert.match(html, /data-pool-cred-group="ai_keys"/);
  // Every state has a non-empty owner word (a reason is never empty).
  const states = ['using_shared', 'own_account', 'cant_use', 'waiting_for_holder', 'member_too_old'];
  states.forEach((state) => {
    const chip = shared.poolCredentialChip({ displayName: 'M', state, code: 'decrypt_failed' }, escapeHtml);
    assert.ok(chip.length > 'M'.length, `${state} renders a word`);
    assert.doesNotMatch(chip, /undefined|null/);
  });
});

test('poolMachineOnlyHtml: the five sign-in surfaces, N/M, in the fixed provider order', () => {
  const html = shared.poolMachineOnlyHtml(CRED_STATUS.machineOnly, { escape: escapeHtml });
  assert.match(html, /Signed in on each machine \(not shareable\)/);
  assert.deepEqual(
    (html.match(/data-mo-provider="([a-z_]+)"/g) || []).map((m) => m.slice('data-mo-provider="'.length, -1)),
    ['claude_cli', 'codex', 'github', 'slack', 'imessage'],
  );
  assert.match(html, /Claude CLI 2\/2/);
  assert.match(html, /Codex 2\/2/);
  assert.match(html, /GitHub 0\/2/);
  assert.match(html, /Slack 1\/2/);
  assert.match(html, /iMessage 1\/2/);
  // Read-only: no switch, no action.
  assert.equal((html.match(/<input/g) || []).length, 0);
  assert.deepEqual(shared.poolMachineOnlyHtml(null, { escape: escapeHtml }), shared.poolMachineOnlyHtml([], { escape: escapeHtml }));
});

test('the off-switch confirmation carries the honesty text verbatim', () => {
  const HONESTY = 'If that machine is lost or untrusted, revoke the Google access at myaccount.google.com/permissions and replace the AI provider keys at each provider.';
  assert.equal(shared.POOL_UNSHARE_HONESTY, HONESTY);
  assert.ok(shared.POOL_UNSHARE_CONFIRM.includes(HONESTY), 'the confirmation ends in the honesty sentence');
  assert.match(shared.POOL_UNSHARE_CONFIRM, /removes the pool copies/);
  assert.match(shared.POOL_UNSHARE_CONFIRM, /cannot revoke a credential a machine has already read/);
  assert.equal(section.MSC_UNSHARE_HONESTY, HONESTY);
  assert.ok(section.mscUnshareConfirmText('google').includes(HONESTY));
});

test('desktop and phone render the SAME section bytes from the SAME module file', () => {
  // The section module is the one copy both shells load, so the rendered bytes cannot depend on the
  // surface — only on the escaper, and both pages' escapers are the same 5-character replacement.
  const desktopHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const phoneHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'index.html'), 'utf8');
  assert.match(desktopHtml, /<script src="js\/machines-shared-config-section\.js\?v=/);
  assert.match(phoneHtml, /<script src="\/js\/machines-shared-config-section\.js\?v=/);
  assert.match(desktopHtml, /<script src="js\/pool-config-controller\.js\?v=/);
  assert.match(phoneHtml, /<script src="\/js\/pool-config-controller\.js\?v=/);

  // Same data + the two pages' own escapers (identical implementations) => byte-identical section.
  const desktopEsc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
  const phoneEsc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
  const data = { config: GROUPS_SNAPSHOT, credentials: CRED_STATUS };
  assert.equal(
    section.sharedConfigSectionHtml(data, { escape: desktopEsc }),
    section.sharedConfigSectionHtml(data, { escape: phoneEsc }),
  );
  // Deterministic: the same input twice is the same bytes.
  assert.equal(
    section.sharedConfigSectionHtml(data, { escape: desktopEsc }),
    section.sharedConfigSectionHtml(data, { escape: desktopEsc }),
  );
});

test('sharedConfigSectionHtml degrades in every unloaded state', () => {
  const call = (data) => section.sharedConfigSectionHtml(data, { escape: escapeHtml });
  assert.match(call({ notApplicable: true }), /not part of a machine pool/);
  assert.match(call({ error: '<boom>' }), /&lt;boom&gt;/);
  assert.match(call({ loading: true }), /Loading shared configuration/);
  assert.match(call(null), /Loading shared configuration/);
  assert.match(call({ config: null, credentials: null }), /Loading shared configuration/);
  // A loaded but empty payload is an empty body, never a throw.
  assert.equal(call({ config: { registers: [] }, credentials: { groups: [], machineOnly: [] } }), '');
});

test('the section shell carries its own heading and the loading body', () => {
  const shell = section.mscSectionShell(section.MSC_LOADING_HTML);
  assert.match(shell, /data-shared-config/);
  assert.match(shell, /data-shared-config-body/);
  assert.match(shell, /<h3 id="shared-config-title">Shared configuration<\/h3>/);
  assert.match(shell, /set once, every machine uses it/);
});

// ── the ONE controller three surfaces share (public/js/pool-config-controller.js) ─────────
// The controller's cases live here rather than in a file of their own: the tests/ file-count ceiling
// is at its limit, and they sit beside the presenter they render through.
const { createPoolConfigController } = require('../public/js/pool-config-controller.js');

const CTRL_CONFIG = {
  instanceId: 'hub',
  isHub: true,
  registers: [
    {
      key: 'memda.model_default.chat', value: { routeMode: 'pinned', identityId: 'x', modelRegistryId: 'hub-chat' },
      rev: 3, origin_instance_id: 'hub', override: 0, override_value: null, status: 'served', status_code: '', status_detail: '', updated_at: 'x',
    },
    {
      key: 'ctm.approval_blocklist_enabled', value: true,
      rev: 2, origin_instance_id: 'hub', override: 0, override_value: null, status: 'served', status_code: '', status_detail: '', updated_at: 'x',
    },
    {
      key: 'ctm.ui_theme_mode', value: 'dark',
      rev: 2, origin_instance_id: 'hub', override: 0, override_value: null, status: 'served', status_code: '', status_detail: '', updated_at: 'x',
    },
    {
      key: 'ctm.backup_retention_days', value: 30,
      rev: 2, origin_instance_id: 'hub', override: 0, override_value: null, status: 'served', status_code: '', status_detail: '', updated_at: 'x',
    },
  ],
};

const CTRL_STATUS = {
  groups: [{
    groupId: 'google', label: 'Google accounts', shared: true,
    items: [{ itemKey: 'google:a@b.c', label: 'a@b.c' }],
    machines: [{ instanceId: 'hub', displayName: 'Hub machine', state: 'own_account', code: '', detail: '' }],
  }],
  machineOnly: [{ instanceId: 'hub', provider: 'codex', state: 'signed_in', code: 'signed_in' }],
};

function httpError(status, body) {
  return Object.assign(new Error('HTTP ' + status), { status, body: body || null });
}

// A transport that answers the two owner reads and records every call.
function recorder(overrides) {
  const calls = [];
  const fetchJson = (requestPath, init) => {
    calls.push({ path: requestPath, init: init || {} });
    const o = overrides || {};
    if (typeof o.fetchJson === 'function') {
      const result = o.fetchJson(requestPath, init || {});
      if (result !== undefined) return result;
    }
    if (requestPath === '/api/pool/config') return Promise.resolve(CTRL_CONFIG);
    if (requestPath === '/api/pool/credentials/status') return Promise.resolve(CTRL_STATUS);
    return Promise.resolve({ ok: true });
  };
  return { calls, fetchJson };
}

test('controller: load() reads both owner routes, exposes rows/groups, and caches', async () => {
  const t = recorder();
  const ctrl = createPoolConfigController({ fetchJson: t.fetchJson, esc: escapeHtml });
  await ctrl.load(false);
  assert.deepEqual(t.calls.map((c) => c.path), ['/api/pool/config', '/api/pool/credentials/status']);
  assert.equal(ctrl.state.loaded, true);
  assert.equal(ctrl.error(), '');
  assert.equal(ctrl.notApplicable(), false);
  assert.equal(ctrl.rows().length, 4);
  assert.deepEqual(Object.keys(ctrl.groups()), ['model', 'approvals', 'appearance', 'other']);
  assert.deepEqual(ctrl.groups().model.map((r) => r.key), ['memda.model_default.chat']);
  assert.deepEqual(ctrl.groups().approvals.map((r) => r.key), ['ctm.approval_blocklist_enabled']);
  assert.deepEqual(ctrl.groups().appearance.map((r) => r.key), ['ctm.ui_theme_mode']);
  assert.deepEqual(ctrl.groups().other.map((r) => r.key), ['ctm.backup_retention_days']);
  assert.equal(ctrl.credentialGroups().length, 1);
  assert.equal(ctrl.machineOnly().length, 1);
  await ctrl.load(false);            // no-op: already loaded, not forced
  assert.equal(t.calls.length, 2);
  await ctrl.load(true);             // forced re-read
  assert.equal(t.calls.length, 4);
});

test('controller: a non-participant 409 pool_dev_instance is notApplicable, not an error', async () => {
  const t = recorder({ fetchJson: () => Promise.reject(httpError(409, { code: 'pool_dev_instance' })) });
  const ctrl = createPoolConfigController({ fetchJson: t.fetchJson });
  await ctrl.load(true);
  assert.equal(ctrl.notApplicable(), true);
  assert.equal(ctrl.error(), '');
  assert.equal(ctrl.snapshot(), null);
  assert.equal(ctrl.status(), null);
});

test('controller: a failed credential read never hides the config groups', async () => {
  const t = recorder({ fetchJson: (p) => (p === '/api/pool/credentials/status' ? Promise.reject(httpError(500, {})) : undefined) });
  const ctrl = createPoolConfigController({ fetchJson: t.fetchJson });
  await ctrl.load(true);
  assert.equal(ctrl.error(), '');
  assert.equal(ctrl.rows().length, 4);
  assert.equal(ctrl.credentialGroups().length, 0);
});

test('controller: a failed config read is the section error, and there is no transport fallback', async () => {
  const t = recorder({ fetchJson: (p) => (p === '/api/pool/config' ? Promise.reject(httpError(500, { error: 'boom' })) : undefined) });
  const ctrl = createPoolConfigController({ fetchJson: t.fetchJson });
  await ctrl.load(true);
  assert.equal(ctrl.error(), 'HTTP 500');
  assert.equal(ctrl.rows(), null);
  assert.equal(ctrl.state.loaded, true);

  const bare = createPoolConfigController({});
  await bare.load(true);
  assert.equal(bare.error(), 'no transport');
});

test('controller: setSnapshot() adopts a caller-read snapshot with no fetch', () => {
  const t = recorder();
  const ctrl = createPoolConfigController({ fetchJson: t.fetchJson });
  ctrl.setSnapshot(CTRL_CONFIG, CTRL_STATUS);
  assert.equal(ctrl.state.loaded, true);
  assert.equal(ctrl.rows().length, 4);
  assert.equal(ctrl.credentialGroups().length, 1);
  assert.equal(t.calls.length, 0);
});

test('controller: write() PUTs/DELETEs the override, scopes a member, and reloads', async () => {
  const t = recorder();
  let reloads = 0;
  const ctrl = createPoolConfigController({ fetchJson: t.fetchJson, onReload: () => { reloads += 1; } });
  ctrl.setSnapshot(CTRL_CONFIG, CTRL_STATUS);

  assert.equal(await ctrl.write('ctm.ui_theme_mode', 'light', ''), true);
  let write = t.calls.find((c) => c.init.method === 'PUT');
  assert.equal(write.path, '/api/pool/config/ctm.ui_theme_mode/override');
  assert.deepEqual(write.init.body, { value: 'light' });
  assert.equal(write.init.headers['Content-Type'], 'application/json');
  assert.equal(reloads, 1);
  assert.deepEqual(t.calls.map((c) => c.path), [
    '/api/pool/config/ctm.ui_theme_mode/override',    // the write itself
    '/api/pool/config',                               // then both reads, so the row shows the new state
    '/api/pool/credentials/status',
  ]);

  t.calls.length = 0;
  await ctrl.write('ctm.ui_theme_mode', 'light', 'box-b');
  assert.equal(t.calls[0].path, '/api/pool/config/ctm.ui_theme_mode/override?machine=box-b');

  t.calls.length = 0;
  await ctrl.write('ctm.ui_theme_mode', undefined, 'box-b');
  assert.equal(t.calls[0].init.method, 'DELETE');
  assert.equal(t.calls[0].init.body, undefined);
});

test('controller: write() reports an override_refused through the toast and stops', async () => {
  const toasts = [];
  const t = recorder({
    fetchJson: (_p, init) => (init && init.method === 'PUT'
      ? Promise.reject(httpError(422, { code: 'override_refused', upstream_code: 'pin_not_servable' }))
      : undefined),
  });
  const ctrl = createPoolConfigController({ fetchJson: t.fetchJson, toast: (m) => toasts.push(m) });
  ctrl.setSnapshot(CTRL_CONFIG, CTRL_STATUS);
  assert.equal(await ctrl.write('ctm.ui_theme_mode', 'light', ''), false);
  assert.deepEqual(toasts, ['Refused upstream: pin_not_servable']);
  assert.equal(t.calls.length, 1, 'the failure path stops before load(true)');
});

test('controller: setShare() confirms only an OFF switch, and sends nothing when declined', async () => {
  const confirmations = [];
  const t = recorder();
  const ctrl = createPoolConfigController({
    fetchJson: t.fetchJson,
    confirmOff: (groupId) => { confirmations.push(groupId); return true; },
  });
  ctrl.setSnapshot(CTRL_CONFIG, CTRL_STATUS);

  assert.equal(await ctrl.setShare('google', true), true);
  assert.deepEqual(confirmations, [], 'turning a switch ON asks nothing');
  assert.deepEqual(t.calls[0], {
    path: '/api/pool/credentials/share',
    init: { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: { group: 'google', shared: true } },
  });

  t.calls.length = 0;
  assert.equal(await ctrl.setShare('google', false), true);
  assert.deepEqual(confirmations, ['google']);
  assert.deepEqual(t.calls[0].init.body, { group: 'google', shared: false });

  const declined = createPoolConfigController({ fetchJson: t.fetchJson, confirmOff: () => false });
  declined.setSnapshot(CTRL_CONFIG, CTRL_STATUS);
  t.calls.length = 0;
  assert.equal(await declined.setShare('google', false), false);
  assert.equal(t.calls.length, 0);
});

test('controller: setShare() surfaces a failed switch through the toast', async () => {
  const toasts = [];
  const t = recorder({ fetchJson: (p) => (p === '/api/pool/credentials/share' ? Promise.reject(httpError(500, {})) : undefined) });
  const ctrl = createPoolConfigController({ fetchJson: t.fetchJson, toast: (m) => toasts.push(m) });
  ctrl.setSnapshot(CTRL_CONFIG, CTRL_STATUS);
  assert.equal(await ctrl.setShare('ai_keys', true), false);
  assert.equal(toasts.length, 1);
  assert.match(toasts[0], /Could not change sharing/);
});

// ── wire(): ONE delegated listener pair on the section host ─────────────────────────────────────
function fakeHost() {
  const handlers = {};
  return {
    handlers,
    addEventListener(type, fn) { (handlers[type] = handlers[type] || []).push(fn); },
    contains() { return true; },
  };
}
function fire(host, type, event) { (host.handlers[type] || []).forEach((fn) => fn(event)); }

// A machine row node with the two hooks the controller reads: the choices span and the select.
function machineNode(selectValue) {
  const span = { hidden: true };
  const select = { value: selectValue };
  return {
    span,
    select,
    querySelector(sel) {
      if (sel === '.pool-config-choices') return span;
      if (sel === '[data-pool-choices]') return select;
      return null;
    },
  };
}

function poolButton(key, instance, action, machine) {
  const attrs = { 'data-pool-key': key, 'data-pool-instance': instance, 'data-pool-action': action };
  const node = { getAttribute: (n) => (n in attrs ? attrs[n] : null) };
  node.closest = (sel) => (sel === '[data-pool-action]' ? node : (sel === '.pool-config-machine' ? machine : null));
  return node;
}

test('controller: wire() binds once, and dispatches set / apply / clear with the right scope', async () => {
  const t = recorder();
  const ctrl = createPoolConfigController({ fetchJson: t.fetchJson });
  ctrl.setSnapshot(CTRL_CONFIG, CTRL_STATUS);
  const host = fakeHost();
  ctrl.wire(host);
  ctrl.wire(host);
  assert.equal(host.handlers.click.length, 1, 'a second wire() on the same node does not double-bind');
  assert.equal(host.handlers.change.length, 1);

  const machine = machineNode(shared.poolConfigValueKey({ routeMode: 'pinned', identityId: 'x', modelRegistryId: 'hub-chat' }));
  const setBtn = poolButton('memda.model_default.chat', 'hub', 'set', machine);
  fire(host, 'click', { target: { closest: (sel) => (sel === '[data-pool-action]' ? setBtn : null) } });
  assert.equal(machine.span.hidden, false);
  assert.equal(t.calls.length, 0, '"set" writes nothing');

  // "apply" maps the option's stable value key back to the real value; a SELF row (instanceId ===
  // snapshot.instanceId) writes plain, with no ?machine= scope.
  const applyBtn = poolButton('memda.model_default.chat', 'hub', 'apply', machine);
  fire(host, 'click', { target: { closest: (sel) => (sel === '[data-pool-action]' ? applyBtn : null) } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(t.calls[0].path, '/api/pool/config/memda.model_default.chat/override');
  assert.deepEqual(t.calls[0].init.body, { value: { routeMode: 'pinned', identityId: 'x', modelRegistryId: 'hub-chat' } });

  t.calls.length = 0;
  const clearBtn = poolButton('memda.model_default.chat', 'box-b', 'clear', machine);
  fire(host, 'click', { target: { closest: (sel) => (sel === '[data-pool-action]' ? clearBtn : null) } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(t.calls[0].path, '/api/pool/config/memda.model_default.chat/override?machine=box-b');
  assert.equal(t.calls[0].init.method, 'DELETE');
});

test('controller: wire() turns a share change into setShare and reverts a refused toggle', async () => {
  const t = recorder();
  const ctrl = createPoolConfigController({ fetchJson: t.fetchJson });
  ctrl.setSnapshot(CTRL_CONFIG, CTRL_STATUS);
  const host = fakeHost();
  ctrl.wire(host);

  const on = { checked: true, getAttribute: () => 'google', matches: (sel) => sel === '[data-pool-share]' };
  fire(host, 'change', { target: on });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(t.calls[0].path, '/api/pool/credentials/share');
  assert.deepEqual(t.calls[0].init.body, { group: 'google', shared: true });

  const failing = createPoolConfigController({
    fetchJson: (p) => (p === '/api/pool/credentials/share' ? Promise.reject(httpError(500, {})) : Promise.resolve(CTRL_CONFIG)),
    toast: () => {},
  });
  failing.setSnapshot(CTRL_CONFIG, CTRL_STATUS);
  const host2 = fakeHost();
  failing.wire(host2);
  const off = { checked: false, getAttribute: () => 'ai_keys', matches: (sel) => sel === '[data-pool-share]' };
  fire(host2, 'change', { target: off });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(off.checked, true, 'a refused toggle reverts');
});

test('controller: wire() ignores an event that did not come from a pool control', () => {
  const t = recorder();
  const ctrl = createPoolConfigController({ fetchJson: t.fetchJson });
  ctrl.setSnapshot(CTRL_CONFIG, CTRL_STATUS);
  const host = fakeHost();
  ctrl.wire(host);
  fire(host, 'click', { target: { closest: () => null } });
  fire(host, 'change', { target: { matches: () => false } });
  assert.equal(t.calls.length, 0);
});

// ── readable rows, values shown once, scoped CSS ────────────────────────────────────────────────
// - owner-facing labels and human value summaries (no raw key, no JSON dump);
// - a group's values show once (summary collapsed, per-key lines open);
// - real, scoped, shipped CSS — the section carries its own stylesheet and every class it
//   renders is styled by it.

function mkReg(key, value) {
  return {
    key, value, rev: 1, origin_instance_id: 'hub', override: 0, override_value: null,
    status: 'served', status_code: '', status_detail: '', updated_at: 'x',
  };
}

// A snapshot that spans all four groups and both value shapes the review called out: a boolean
// (`ctm.program_lane_suggestion`) and a JSON object (`ctm.ui_notify_prefs`), plus a key no map knows.
const LABEL_SNAPSHOT = {
  instanceId: 'hub',
  isHub: true,
  registers: [
    mkReg('memda.model_default.chat', { modelRegistryId: 'deepseek-v4.1-flash' }),
    mkReg('memda.delegate_default.claude', { model: 'gpt-5.1-codex' }),
    mkReg('ctm.program_lane_suggestion', true),
    mkReg('ctm.staffing_defaults', 16),
    mkReg('ctm.approval_blocklist_enabled', true),
    mkReg('ctm.auto_approval_verifier_enabled', false),
    mkReg('ctm.ui_theme_mode', 'dark'),
    mkReg('ctm.ui_notify_prefs', { sounds: true, notifications: false }),
    mkReg('ctm.backup_retention_days', 30),
    mkReg('pool.share.google', true),
    mkReg('an.unknown_discovered_key', { a: 1, b: 'x' }),
  ],
  members: [],
};

test('config rows read as words — no raw key and no JSON dump in the visible text', () => {
  const rows = shared.poolConfigRows(LABEL_SNAPSHOT);
  const html = shared.poolConfigGroupsHtml(rows, { escape: escapeHtml });
  const text = html.replace(/<[^>]*>/g, ' ');
  // The dashed key never reaches the reader (the raw key lives only in `data-pool-key`).
  assert.doesNotMatch(text, /\b(?:ctm|memda|pool)\.[a-z_]+/, 'no raw config key is visible');
  // Neither does a JSON dump: no braces, no `":` pair.
  assert.doesNotMatch(text, /[{}]/, 'no braces are visible');
  assert.doesNotMatch(text, /":/, 'no raw JSON key is visible');
  // The owner words the Settings / Defaults UI already uses are the ones shown.
  assert.match(text, /Program lanes: on/);
  assert.match(text, /Blocklist: on/);
  // The collapsed summary is capped at 3 items, so this 4th approvals key is drawn by its own open-group
  // key line — where the label span sits before the colon, and the tag-strip above leaves a space there.
  assert.match(text, /Verifier\s*:\s*off/);
  assert.match(text, /Theme: dark/);
  assert.match(text, /Notifications: sounds on, notifications off/);
  assert.match(text, /Backup retention: 30/);
  assert.match(text, /Chat: deepseek-v4\.1-flash/);
  assert.match(text, /Claude: gpt-5\.1-codex/);
  // A key with no POOL_CONFIG_KEY_INFO entry is DROPPED, never humanised onto the page.
  const keys = rows.map((r) => r.key);
  assert.equal(keys.includes('an.unknown_discovered_key'), false, 'an undescribed key is not drawn');
  assert.doesNotMatch(text, /unknown discovered key/);
});

test('poolConfigValueSummary is human for scalars, the prefs object, and unknown objects', () => {
  assert.equal(shared.poolConfigValueSummary('ctm.program_lane_suggestion', true), 'on');
  assert.equal(shared.poolConfigValueSummary('ctm.auto_approval_verifier_enabled', false), 'off');
  assert.equal(shared.poolConfigValueSummary('ctm.backup_retention_days', 30), '30');
  assert.equal(shared.poolConfigValueSummary('ctm.ui_theme_mode', 'dark'), 'dark');
  assert.equal(shared.poolConfigValueSummary('ctm.ui_notify_prefs', { sounds: true, notifications: false }),
    'sounds on, notifications off');
  assert.equal(shared.poolConfigValueSummary('memda.model_default.chat', { modelRegistryId: 'm1' }), 'm1');
  assert.equal(shared.poolConfigValueSummary('memda.delegate_default.codex', { model: 'gpt-x', route_id: 'r' }), 'gpt-x');
  assert.equal(shared.poolConfigValueSummary('ctm.approval_blocklist_config', { enabled: true, patterns: [1, 2, 3] }),
    'enabled on · patterns set');
  assert.equal(shared.poolConfigValueSummary('x', null), 'default');
  assert.equal(shared.poolConfigValueSummary('x', undefined), 'default');
  // A value that arrives as a JSON *string* is decoded and summarised — never shown as raw JSON. A
  // plain string that merely starts with a brace/bracket is not JSON, so it is shown as itself.
  assert.equal(shared.poolConfigValueSummary('ctm.approval_blocklist_config', '{"enabled":true,"patterns":[1,2,3]}'),
    'enabled on · patterns set');
  assert.equal(shared.poolConfigValueSummary('ctm.ui_notify_prefs', '{"sounds":true,"notifications":false}'),
    'sounds on, notifications off');
  assert.equal(shared.poolConfigValueSummary('k', '[draft]'), '[draft]');
  assert.doesNotMatch(shared.poolConfigValueSummary('k', '{"a":1,"b":{"c":2}}'), /[{}"]/);
  // Whatever the shape, a summary never carries raw JSON punctuation.
  for (const value of [{ a: 1 }, { a: { b: 2 } }, [1, 2], { a: 'x'.repeat(500) }]) {
    assert.doesNotMatch(shared.poolConfigValueSummary('k', value), /[{}"]/);
  }
});

test('a known key uses the UI wording, an unknown one is humanised', () => {
  assert.equal(shared.poolConfigLabel('ctm.prompt_intent_classifier_enabled'), 'AI intent backstop');
  assert.equal(shared.poolConfigLabel('ctm.ui_notify_prefs'), 'Notifications');
  assert.equal(shared.poolConfigLabel('ctm.program_lane_suggestion'), 'Program lanes');
  assert.equal(shared.poolConfigLabel('ctm.ui_theme_mode'), 'Theme');
  assert.equal(shared.poolConfigLabel('ctm.approval_blocklist_enabled'), 'Blocklist');
  // The role / delegate names the Defaults panel has always shown are unchanged.
  assert.equal(shared.poolConfigLabel('memda.model_default.judge'), 'Judge');
  assert.equal(shared.poolConfigLabel('memda.delegate_default.dsh'), 'DeepSeek Harness');
  // A key neither map knows still reads as words, never a dashed key.
  assert.equal(shared.poolConfigLabel('ctm.some_new_flag'), 'Some new flag');
  assert.equal(shared.poolConfigLabel('memda.model_default.brandnew'), 'Brandnew');
  assert.equal(shared.poolConfigLabel('pool.share.something_new'), 'Share something new');
  assert.equal(shared.poolConfigLabel(''), 'Setting');
  assert.equal(shared.poolConfigHumaniseKey('ctm.ui_notify_prefs'), 'Ui notify prefs');
});

test('a group shows its values once — summary collapsed, per-key lines when open', () => {
  const rows = shared.poolConfigRows(LABEL_SNAPSHOT);
  const html = shared.poolConfigGroupsHtml(rows, { escape: escapeHtml });
  const from = html.indexOf('data-pool-group="model"');
  const modelGroup = html.slice(from, html.indexOf('</details>', from));
  // Exactly one summary line and one key line per member: the value is written down once each way.
  assert.equal((modelGroup.match(/class="pool-config-group-summary"/g) || []).length, 1);
  assert.equal((modelGroup.match(/class="pool-config-key"/g) || []).length, 2);
  // The rule that stops the two showing together: while the group is open, the summary steps aside.
  const css = section.MSC_STYLE_LINES.join('\n');
  assert.match(css, /\.pool-config-group\[open\][^{]*\.pool-config-group-summary[^{]*\{display:none\}/);
  assert.match(css, /\.pool-config-group\[open\][^{]*\.pool-config-group-reason[^{]*\{display:none\}/);
});

test('the section injects its own scoped stylesheet once, and every class it renders is styled', () => {
  // Every class the section actually renders has a rule — no unstyled class ships.
  const data = { config: LABEL_SNAPSHOT, credentials: CRED_STATUS };
  const markup = section.mscSectionShell(section.sharedConfigSectionHtml(data, { escape: escapeHtml }));
  const rendered = new Set();
  for (const m of markup.matchAll(/class="([^"]*)"/g)) {
    m[1].split(/\s+/).filter(Boolean).forEach((c) => rendered.add(c));
  }
  assert.ok(rendered.size > 12, `the section renders several classes (${rendered.size})`);
  const styled = new Set();
  for (const line of section.MSC_STYLE_LINES) {
    for (const m of line.slice(0, line.indexOf('{')).matchAll(/\.([a-zA-Z][\w-]*)/g)) styled.add(m[1]);
  }
  assert.deepEqual([...rendered].filter((c) => !styled.has(c)), [], 'every rendered class is styled');
  // Scoped: no rule reaches a bare element or an unrelated selector. The one id-scoped rule (the phone
  // card's own grid track, so the section cannot widen it) targets only #phone-machines-card.
  for (const line of section.MSC_STYLE_LINES) {
    assert.match(line, /^#phone-machines-card(?: \.machines-shared-config)?\{|^\.machines-shared-config/, `scoped: ${line}`);
  }
  // ONE <style> per document; idempotent; a bare document is a no-op, never a throw.
  const head = { children: [], appendChild(el) { this.children.push(el); } };
  const doc = {
    head,
    createElement(tag) { return { tag, id: '', textContent: '' }; },
    getElementById(id) { return head.children.find((el) => el.id === id) || null; },
  };
  const first = section.mscEnsureStyles(doc);
  assert.equal(head.children.length, 1);
  assert.equal(first.id, section.MSC_STYLE_ID);
  assert.equal(first.textContent, section.MSC_STYLE_LINES.join('\n'));
  assert.equal(section.mscEnsureStyles(doc), null, 'a second injection is skipped');
  assert.equal(head.children.length, 1);
  assert.equal(section.mscEnsureStyles({}), null);
  assert.equal(section.mscEnsureStyles(null), null);
  assert.equal(section.mscEnsureStyles(undefined), null);
});

// ── the credential SHARE switch rows are not settings rows ──────────────────────────

// `GET /api/pool/config` can return a switch row twice over — `pool.share.google`
// / `pool.share.ai_keys` (the share registers) and their `ctm.pool.share.*` register-file alias — and the
// page would draw them a second time under "Other shared settings", as raw keys with a bare true/false.
// The credential groups already own ONE switch per group, so poolConfigRows drops them at the source.
test('pool.share.* / ctm.pool.share.* register rows never render as settings rows', () => {
  const reg = (key, value) => ({
    key, value, rev: 3, origin_instance_id: 'hub', override: 0, override_value: null,
    status: 'served', status_code: '', status_detail: '', updated_at: 'x',
  });
  const snapshot = {
    instanceId: 'hub',
    isHub: true,
    registers: [
      reg('pool.share.google', true),
      reg('pool.share.ai_keys', false),
      reg('ctm.pool.share.google', true),
      reg('ctm.pool.share.ai_keys', false),
      reg('ctm.backup_retention_days', 14),
    ],
  };
  const rows = shared.poolConfigRows(snapshot);
  assert.deepEqual(rows.map((row) => row.key), ['ctm.backup_retention_days'], 'only the real setting survives');
  // The rendered markup carries no switch key and no switch row.
  const html = shared.poolConfigRowsHtml(rows, { escape: escapeHtml });
  assert.equal(html.includes('pool.share'), false, `the switch key leaked into the rows: ${html}`);
  assert.equal(html.includes('data-pool-key="ctm.pool.share'), false, `the alias leaked into the rows: ${html}`);
  // A snapshot with ONLY switch rows renders nothing at all.
  assert.deepEqual(shared.poolConfigRows({ instanceId: 'hub', isHub: true, registers: [reg('pool.share.google', true)] }), []);
});

test('poolConfigIsSwitchKey recognises both spellings and nothing else', () => {
  assert.equal(shared.poolConfigIsSwitchKey('pool.share.google'), true);
  assert.equal(shared.poolConfigIsSwitchKey('pool.share.ai_keys'), true);
  assert.equal(shared.poolConfigIsSwitchKey('ctm.pool.share.google'), true);
  assert.equal(shared.poolConfigIsSwitchKey('ctm.pool.share.ai_keys'), true);
  // Negatives: real settings, a look-alike, the bare family, non-strings.
  assert.equal(shared.poolConfigIsSwitchKey('ctm.backup_retention_days'), false);
  assert.equal(shared.poolConfigIsSwitchKey('pool.sharex.google'), false);
  assert.equal(shared.poolConfigIsSwitchKey('pool.share'), false, 'the bare family name is not a key');
  assert.equal(shared.poolConfigIsSwitchKey(''), false);
  assert.equal(shared.poolConfigIsSwitchKey(null), false);
  assert.equal(shared.poolConfigIsSwitchKey(undefined), false);
  assert.equal(shared.poolConfigIsSwitchKey(42), false);
  assert.equal(shared.poolConfigIsSwitchKey({}), false);
});

// ── a realistic snapshot reads as words ─
// The fixture: 320 queue drafts, the internal markers, and the settings values.
const configScope = require('@memda/shared/config-scope');

// A deterministic uuid-shaped id.
function uuidOf(n) {
  return n.toString(16).padStart(8, '0') + '-0000-4000-8000-' + n.toString(16).padStart(12, '0');
}
function draftReg(n) {
  // A real queue draft: { items, mode, savedAt } with a 13-digit epoch (api-prompts.js:6890-6902).
  return mkReg('ctm.queue_draft_' + uuidOf(n), { items: [], mode: 'manual', savedAt: 1796259253812 + n });
}

// 320 drafts + every internal key family + the real settings.
const SNAPSHOT_320_REGISTERS = (function () {
  const regs = [];
  for (let i = 0; i < 320; i += 1) regs.push(draftReg(i));
  regs.push(mkReg('ctm.domain_routing_flip:core', 'flipped'));
  regs.push(mkReg('ctm.domain_routing_flip:telemetry', 'flipped'));
  regs.push(mkReg('ctm.codex_mcp_launch_failures_v1', { server: { count: 3, last: 1796259253812 } }));
  regs.push(mkReg('ctm.ui_active_prompt', uuidOf(4242)));
  regs.push(mkReg('ctm.population_pool_capabilities', ['a', 'b']));
  regs.push(mkReg('ctm.schema_version', 99));
  // the real owner settings, enough to fill the "other" group past the summary cap
  regs.push(mkReg('memda.model_default.chat', { modelRegistryId: 'deepseek-v4.1-flash' }));
  regs.push(mkReg('memda.delegate_default.claude', { model: 'gpt-5.1-codex' }));
  regs.push(mkReg('ctm.backup_retention_days', null));
  regs.push(mkReg('ctm.auto_version', true));
  regs.push(mkReg('ctm.default_context_type', 'conversation'));
  regs.push(mkReg('ctm.usage_limit.account_label.acct-1', 'Work'));
  regs.push(mkReg('ctm.ui_live_status_prompt_dismissed', ['a', 'b', 'c']));
  return regs;
})();

test('the 320-row snapshot draws no uuid, no 13-digit number, no raw key and no JSON', () => {
  const rows = shared.poolConfigRows({ instanceId: 'hub', isHub: true, registers: SNAPSHOT_320_REGISTERS });
  const html = shared.poolConfigGroupsHtml(rows, { escape: escapeHtml });
  const text = html.replace(/<[^>]*>/g, ' ');

  // Every drawn row is a described setting — the drafts, flips, MCP failures and markers are gone.
  const keys = rows.map((r) => r.key);
  assert.equal(keys.some((k) => k.indexOf('queue_draft') !== -1), false, 'no draft row is drawn');
  assert.equal(keys.some((k) => k.indexOf('domain_routing_flip') !== -1), false, 'no flip marker is drawn');
  assert.equal(keys.some((k) => k.indexOf('codex_mcp_launch_failures') !== -1), false, 'no MCP-failure row is drawn');
  assert.equal(keys.some((k) => k.indexOf('ui_active_prompt') !== -1), false, 'no active-prompt row is drawn');
  assert.equal(keys.some((k) => k.indexOf('population_pool_capabilities') !== -1), false, 'no capability row is drawn');
  assert.equal(keys.some((k) => k.indexOf('schema_version') !== -1), false, 'no schema-version row is drawn');

  // The negative assertions.
  assert.doesNotMatch(text, /[0-9a-f]{8}-[0-9a-f]{4}-/, 'no uuid is visible');
  assert.doesNotMatch(text, /[0-9]{13}/, 'no 13-digit epoch ms is visible');
  assert.doesNotMatch(text, /\b(?:ctm|memda|pool)\./, 'no raw config key is visible');
  assert.doesNotMatch(text, /[{}]/, 'no JSON brace is visible');

  // The real settings still read as words.
  assert.match(text, /Chat: deepseek-v4\.1-flash/);
  assert.match(text, /Claude: gpt-5\.1-codex/);
  assert.match(text, /Backup retention: default/);
  // The 4th "other" item: the summary cap keeps it out of the collapsed summary, so it is drawn by its own
  // open-group key line (label span, then colon), which the tag-strip reads as "Account name : Work".
  assert.match(text, /Account name\s*:\s*Work/);
  assert.match(text, /Live-status setup reminders: dismissed for 3 agents/);
});

test('a collapsed group summary is capped at 3 items then "+N more"', () => {
  const rows = shared.poolConfigRows({ instanceId: 'hub', isHub: true, registers: SNAPSHOT_320_REGISTERS });
  const html = shared.poolConfigGroupsHtml(rows, { escape: escapeHtml });
  const summaries = [...html.matchAll(/class="pool-config-group-summary">([^<]*)</g)].map((m) => m[1]);
  assert.ok(summaries.length >= 1);
  let sawMore = false;
  for (const s of summaries) {
    const more = s.match(/ \+\d+ more$/);
    if (more) sawMore = true;
    const core = more ? s.slice(0, s.length - more[0].length) : s;
    const items = core ? core.split(' · ') : [];
    assert.ok(items.length <= shared.POOL_CONFIG_SUMMARY_MAX, `summary capped at 3: ${s}`);
  }
  // The "other" group holds more than 3 settings, so it must show the overflow marker.
  assert.equal(sawMore, true, 'a group with >3 settings shows "+N more"');
});

test('an open group draws each key line with its one-line help dimmed beneath', () => {
  const rows = shared.poolConfigRows({ instanceId: 'hub', isHub: false, registers: [mkReg('ctm.backup_retention_days', 14)] });
  const html = shared.poolConfigGroupsHtml(rows, { escape: escapeHtml });
  assert.match(html, /class="pool-config-help">How many days of database backups each machine keeps\.</);
});

test('"unset" reads "default", and the dismissed-reminder list reads "dismissed for N agents"', () => {
  assert.equal(shared.poolConfigValueSummary('ctm.backup_retention_days', null), 'default');
  assert.equal(shared.poolConfigValueSummary('memda.model_default.chat', null), 'default');
  assert.equal(shared.poolConfigValueSummary('ctm.ui_live_status_prompt_dismissed', ['a', 'b', 'c']), 'dismissed for 3 agents');
  assert.equal(shared.poolConfigValueSummary('ctm.ui_live_status_prompt_dismissed', []), 'dismissed for 0 agents');
  const html = shared.poolConfigGroupsHtml(
    shared.poolConfigRows({ instanceId: 'hub', registers: [mkReg('ctm.backup_retention_days', null)] }),
    { escape: escapeHtml },
  );
  assert.match(html, /Backup retention: default/);
  assert.doesNotMatch(html, /unset/);
});

test('every POOL_KEYS key and every pool-declared key has a label and help', () => {
  // The scoped→register map (packages/shared/config-scope.js): ctm.setting.X→ctm.X, ctm.ui.X→ctm.ui_X,
  // everything else (memda.kv.*, the model/delegate defaults) keeps its spelling.
  const registerKeyOf = (scoped) => {
    if (scoped.indexOf('ctm.setting.') === 0) return 'ctm.' + scoped.slice('ctm.setting.'.length);
    if (scoped.indexOf('ctm.ui.') === 0) return 'ctm.ui_' + scoped.slice('ctm.ui.'.length);
    return scoped;
  };
  const required = new Set(registry.poolKeys().map((e) => e.key));
  for (const [scoped, decl] of Object.entries(configScope.DECLARATIONS)) {
    if (decl.scope === 'pool') required.add(registerKeyOf(scoped));
  }
  assert.ok(required.size >= 20, `the requirement set is broad (${required.size})`);
  for (const key of required) {
    const info = shared.poolConfigKeyInfo(key);
    assert.ok(info, `no POOL_CONFIG_KEY_INFO entry for ${key}`);
    // A key is either DESCRIBED (a plain label + one-line help) or EXPLICITLY HIDDEN (an internal
    // first-run flag the owner cannot meaningfully change). A hidden entry is dropped from the page the
    // same way an undescribed one is; it still has to be declared here so nothing is silently hidden.
    if (info.hidden === true) continue;
    assert.equal(typeof info.label, 'string');
    assert.ok(info.label.length > 0, `empty label for ${key}`);
    assert.equal(typeof info.help, 'string');
    assert.ok(info.help.length > 0, `empty help for ${key}`);
    // Plain owner English: never a raw dotted key.
    assert.doesNotMatch(info.label, /\b(?:ctm|memda|pool)\./);
  }
});

test('a NEW entry is described (label+help) or explicitly hidden (hidden:true) — never both, never empty', () => {
  // The two internal first-run markers are hidden, and a hidden row never reaches poolConfigRows.
  for (const key of ['ctm.ui_repo_trust_card_answered', 'ctm.ui_prompt_shown']) {
    assert.equal(shared.poolConfigKeyInfo(key).hidden, true, `${key} must be hidden`);
    assert.equal(shared.poolConfigRows({ registers: [{ key, value: true, status: 'served' }] }).length, 0, `${key} must not draw a row`);
  }
  // Every other entry is a described one: no stray `hidden` flag on a row that renders.
  for (const [key, info] of Object.entries(shared.POOL_CONFIG_KEY_INFO)) {
    if (info.hidden === true) continue;
    assert.ok(info.label && info.help, `${key} is neither described nor hidden`);
  }
});

test('poolConfigKeyInfo resolves exact keys, prefix families, and nothing else', () => {
  assert.equal(shared.poolConfigKeyInfo('ctm.backup_retention_days').label, 'Backup retention');
  assert.equal(shared.poolConfigKeyInfo('ctm.usage_limit.account_label.acct-9').label, 'Account name');
  assert.equal(shared.poolConfigKeyInfo('ctm.queue_draft_' + uuidOf(1)), null);
  assert.equal(shared.poolConfigKeyInfo('memda.kv.brain_sync.clock_seed'), null);
  assert.equal(shared.poolConfigKeyInfo(''), null);
  assert.equal(shared.poolConfigKeyInfo(null), null);
  assert.equal(shared.poolConfigKeyInfo(undefined), null);
});

// A member row for the staleness fixture: readAt is the hub's last read.
function mkMember(id, name, reachable, readAt, registers) {
  return { instanceId: id, displayName: name, reachable, readAt, registers: registers || [], roleServing: [] };
}

test('a stale member leaves the chips and the count; one "Not counted" line names each once', () => {
  const now = 1800000000000;
  const H = 3600 * 1000;
  const snap = {
    instanceId: 'hub',
    isHub: true,
    registers: [mkReg('ctm.backup_retention_days', 14)],
    members: [
      mkMember('box-old', 'Offline Laptop', false, now - 25 * H, []),   // offline > 24 h: stale
      mkMember('box-never', 'Never Box', false, 0, []),             // never seen: stale
      mkMember('box-fresh', 'Fresh Box', false, now - 1 * H, []),   // offline 1 h: a current problem
      mkMember('box-up', 'Up Box', true, now - 1 * H, []),
    ],
  };
  const rows = shared.poolConfigRows(snap);
  const html = shared.poolConfigGroupsHtml(rows, { escape: escapeHtml, now });
  const stale = shared.poolConfigStaleLine(rows, { escape: escapeHtml, now });

  // Stale machines are in neither the chips nor the count; the fresh-offline box still is.
  assert.doesNotMatch(html, /Offline Laptop/);
  assert.doesNotMatch(html, /Never Box/);
  assert.match(html, /Fresh Box offline/);
  assert.match(html, /2\/3 using it/);   // self + Up Box use it; Fresh Box is offline

  // One dim line names each stale machine once, with its reason. readAt 0 is "the hub has not
  // read it", never "never connected" — the honest word is "offline".
  assert.match(stale, /class="pool-config-not-counted">Not counted: /);
  assert.match(stale, /Offline Laptop \(offline since /);
  assert.match(stale, /Never Box \(offline\)/);
  assert.doesNotMatch(stale, /never connected/);
  assert.equal((stale.match(/Offline Laptop/g) || []).length, 1);
  assert.equal((stale.match(/Never Box/g) || []).length, 1);

  // The section module prepends the line at the top of the body (the line is the div itself).
  const sectionHtml = section.sharedConfigSectionHtml({ config: snap }, { escape: escapeHtml, now });
  assert.ok(sectionHtml.indexOf('<div class="pool-config-not-counted">') === 0, 'the stale line is the first thing in the body');
});

test('staleness needs a reachable=false member, a readAt past the window, and a clock', () => {
  const now = 1800000000000;
  const DAY = 24 * 3600 * 1000;
  assert.equal(shared.MACHINE_STALE_AFTER_MS, 24 * 3600 * 1000, 'the stale window is 24 h');
  assert.equal(shared.poolConfigIsStaleMember({ reachable: true, readAt: 0 }, now), false);
  assert.equal(shared.poolConfigIsStaleMember({ reachable: false, readAt: 0 }, undefined), true, 'never seen is stale with no clock');
  assert.equal(shared.poolConfigIsStaleMember({ reachable: false, readAt: now - DAY }, now), true, 'exactly 24 h is stale');
  assert.equal(shared.poolConfigIsStaleMember({ reachable: false, readAt: now - DAY + 1 }, now), false, 'just under 24 h is not');
  assert.equal(shared.poolConfigIsStaleMember({ reachable: false, readAt: now - 1000 }, undefined), false, 'no clock: an aged box is not judged stale');
  assert.equal(shared.poolConfigIsStaleMember(null, now), false);
  // The failure path of the line/collector.
  assert.equal(shared.poolConfigStaleLine([], { escape: escapeHtml, now }), '');
  assert.equal(shared.poolConfigStaleLine(null, { escape: escapeHtml, now }), '');
  assert.deepEqual(shared.poolConfigStaleMachines(null, now), []);
});

test('poolConfigPacificTime pins an epoch to Pacific, never a raw 13-digit number', () => {
  assert.equal(shared.poolConfigPacificTime(1796259253812), 'Dec 2, 4:54 PM PT');
  assert.equal(shared.poolConfigPacificTime('x'), '');
  assert.equal(shared.poolConfigPacificTime(NaN), '');
  assert.equal(shared.poolConfigPacificTime(null), '');
  // A value summary formats an epoch-shaped number as PT, and leaves a plain number alone.
  assert.equal(shared.poolConfigValueSummary('ctm.backup_retention_days', 1796259253812), 'Dec 2, 4:54 PM PT');
  assert.doesNotMatch(shared.poolConfigValueSummary('k', 1796259253812), /[0-9]{13}/);
  assert.equal(shared.poolConfigValueSummary('ctm.backup_retention_days', 30), '30');
  // A nested object's epoch field is formatted too.
  assert.equal(shared.poolConfigValueSummary('k', { at: 1796259253812 }), 'at Dec 2, 4:54 PM PT');
});

// ── the "Not counted" line wraps at 390px and never claims "never connected"; credential chips
//    drop stale machines and never print a raw code. ─────────────────────────────────────────────────────────────────────────────────────

test('the stale reason reads "offline" / "offline since <PT>", never "never connected"', () => {
  const now = 1800000000000;
  const snap = {
    instanceId: 'hub',
    isHub: true,
    registers: [mkReg('ctm.backup_retention_days', 14)],
    members: [
      mkMember('box-old', 'Offline Laptop', false, now - 25 * 3600 * 1000, []),  // readAt known, past 24 h
      mkMember('box-never', 'Never Box', false, 0, []),                      // readAt 0 = the hub never read it
    ],
  };
  const rows = shared.poolConfigRows(snap);
  const line = shared.poolConfigStaleLine(rows, { escape: escapeHtml, now });
  // readAt known -> "offline since <Mon D, h:mm AM PT>" (Pacific time).
  assert.match(line, /Offline Laptop \(offline since [A-Z][a-z]{2} \d+, \d+:\d\d [AP]M PT\)/);
  // readAt 0 -> the bare honest word; NEVER "never connected".
  assert.match(line, /Never Box \(offline\)/);
  assert.doesNotMatch(line, /never connected/i);
  // A no-clock call still degrades to the bare word (never an epoch). Without a clock only the
  // never-read (readAt 0) machine is stale, so the aged box is not judged.
  const noClock = shared.poolConfigStaleLine(rows, { escape: escapeHtml });
  assert.match(noClock, /Never Box \(offline\)/);
  assert.doesNotMatch(noClock, /Offline Laptop/);
});

test('stale machines are dropped from the credential-group chips (same rule as the config chips)', () => {
  const now = 1800000000000;
  const snap = {
    instanceId: 'hub',
    isHub: true,
    registers: [mkReg('ctm.backup_retention_days', 14)],
    members: [
      mkMember('old-box', 'old-box', false, now - 10 * 24 * 3600 * 1000, []), // stale: last read 10 d ago
      mkMember('never-seen', 'never-seen', false, 0, []),                     // stale: readAt 0
      mkMember('fresh-box', 'fresh-box', false, now - 3600 * 1000, []),       // a FRESH outage: still shown
    ],
  };
  const rows = shared.poolConfigRows(snap);
  const staleIds = {};
  shared.poolConfigStaleMachines(rows, now).forEach((m) => { staleIds[m.instanceId] = true; });
  assert.deepEqual(Object.keys(staleIds).sort(), ['never-seen', 'old-box']);

  const group = {
    groupId: 'google', label: 'Google accounts', shared: true, items: [],
    machines: [
      { instanceId: 'hub', displayName: 'Hub machine', state: 'own_account', code: '' },
      { instanceId: 'old-box', displayName: 'old-box', state: 'cant_use', code: 'machine_unreachable' },
      { instanceId: 'never-seen', displayName: 'never-seen', state: 'cant_use', code: 'machine_unreachable' },
      { instanceId: 'fresh-box', displayName: 'fresh-box', state: 'cant_use', code: 'machine_unreachable' },
    ],
  };
  const filtered = shared.poolCredentialGroupHtml(group, { escape: escapeHtml, staleInstanceIds: staleIds });
  assert.doesNotMatch(filtered, /old-box/);
  assert.doesNotMatch(filtered, /never-seen/);
  // The chip reads the owner's words; the code is gone (the escaper turns its "'" into &#39;).
  assert.match(filtered, /fresh-box: can't use: can&#39;t reach it/);
  assert.doesNotMatch(filtered, /machine_unreachable/);
  // Without the set, every machine keeps its chip (the drop is the set's doing, not the machine's state).
  const all = shared.poolCredentialGroupHtml(group, { escape: escapeHtml });
  assert.equal((all.match(/class="pool-cred-chip"/g) || []).length, 4);

  // The section wires it end to end: the stale members' chips are gone from the rendered section, while
  // their names still appear once — in the "Not counted" line — never as a credential chip.
  const sectionHtml = section.sharedConfigSectionHtml(
    { config: snap, credentials: { groups: [group], machineOnly: [] } },
    { escape: escapeHtml, now },
  );
  assert.doesNotMatch(sectionHtml, /pool-cred-chip" data-pool-instance="old-box"/);
  assert.doesNotMatch(sectionHtml, /pool-cred-chip" data-pool-instance="never-seen"/);
  assert.match(sectionHtml, /pool-cred-chip" data-pool-instance="fresh-box"/);
  assert.match(sectionHtml, /Not counted: /);
});

test('a credential chip never prints a raw code — every emitted code reads the owner\'s words', () => {
  // Every code lib/pool-credentials.js can put on a credential machine row (status() -> machine.code):
  // the sweep refusals, the `http_<status>` form, the local-row refusals and the own-count word.
  const codes = [
    'machine_unreachable', 'forward_unavailable', 'forward_failed', 'push_failed', 'invalid_json',
    'http_500', 'http_503', 'origin_unknown', 'decrypt_failed', 'member_too_old', 'waiting_for_holder',
    'apply_refused:import_failed', 'unknown',
  ];
  for (const code of codes) {
    const text = shared.poolCredentialCodeText(code);
    assert.equal(typeof text, 'string');
    assert.ok(text.length > 0, `${code} maps to words`);
    assert.doesNotMatch(text, /[a-z]_[a-z]/i, `no snake_case survives for ${code}: ${text}`);
    assert.notEqual(text, code, `${code} is not echoed raw`);
  }
  // The documented example, the `http_<status>` and `apply_refused:<code>` forms, and the safe fallback.
  assert.equal(shared.poolCredentialCodeText('machine_unreachable'), "can't reach it");
  assert.equal(shared.poolCredentialCodeText('http_502'), "can't reach it");
  assert.equal(shared.poolCredentialCodeText('apply_refused:import_failed'), "couldn't apply it");
  assert.equal(shared.poolCredentialCodeText('some_unknown_code'), 'not available');
  assert.equal(shared.poolCredentialCodeText('connect ECONNREFUSED 127.0.0.1:9999'), 'not available');
  assert.equal(shared.poolCredentialCodeText(''), 'not available');
  assert.equal(shared.poolCredentialCodeText(null), 'not available');

  // A chip built from a raw code ("never-seen: can't use: machine_unreachable") now reads words.
  // (The escaper turns the word's apostrophe into &#39;, exactly as a real page renders it.)
  const reach = escapeHtml("can't reach it");
  const chip = shared.poolCredentialChip({ displayName: 'never-seen', state: 'cant_use', code: 'machine_unreachable' }, escapeHtml);
  assert.equal(chip, "never-seen: can't use: " + reach);
  assert.doesNotMatch(chip, /machine_unreachable/);
  // The unmapped-state fallback path routes its code through the words too.
  const odd = shared.poolCredentialChip({ displayName: 'M', state: 'weird', code: 'forward_failed' }, escapeHtml);
  assert.equal(odd, 'M: ' + reach);
  assert.doesNotMatch(odd, /forward_failed/);
});

test('the "Not counted" line and the section wrap at 390px (white-space normal, min-width 0)', () => {
  const css = section.MSC_STYLE_LINES.join('\n');
  // The line wraps rather than widening its flex column.
  assert.match(css, /\.pool-config-not-counted\{[^}]*white-space:normal[^}]*overflow-wrap:anywhere/);
  assert.match(css, /\.pool-config-not-counted\{[^}]*min-width:0[^}]*max-width:100%/);
  // The section, its flex column body, the group boxes and the chip rows can all shrink to the viewport.
  assert.match(css, /\.machines-shared-config\{[^}]*box-sizing:border-box[^}]*max-width:100%[^}]*min-width:0/);
  assert.match(css, /\.msc-body\{[^}]*min-width:0/);
  assert.match(css, /\.pool-config-group-machines,[^{]*\{[^}]*min-width:0[^}]*max-width:100%/);
  assert.match(css, /\.pool-config-chip,[^{]*\{[^}]*max-width:100%/);
  // The phone Machines card is a one-column grid; its track is pinned so the section cannot widen it.
  assert.match(css, /#phone-machines-card\{grid-template-columns:minmax\(0,1fr\)\}/);
});


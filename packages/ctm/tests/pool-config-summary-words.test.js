'use strict';

// Two leftovers on the "Shared configuration" section.
//
//   1. `ctm.staffing_defaults` fell through to the generic "k v · k v" object summary, whose nested
//      values printed "N fields" / "N items" and were then cut mid-word ("… · set_by 4 items · tl 2
//      fiel"). Owner-facing values are plain words, never field counts.
//   2. The credential-group chips read the raw instance id ("ctm-example-host-01-3456: using shared") where
//      every config row read "This machine", because the chip had no self id.
//
// The module is loaded exactly as the sibling pool-config tests load it: require()d directly (a classic
// script with a module.exports tail). The presenters are pure over snapshot data — no DOM, no clock.

const { test } = require('node:test');
const assert = require('node:assert/strict');

// Both pages load the one label ladder before this module.
globalThis.CTMMachineLabel = require('../public/js/core/machine-owner-label.js');
const shared = require('../public/js/pool-config-shared.js');
const section = require('../public/js/machines-shared-config-section.js');

// A real escaper, exactly as the desktop (escHtml) and the phone (esc) render one.
function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

// A synthetic staffing row in the shape lib/program/staffing.js writes: one entry per role × harness,
// plus placement and set_by. The two harnesses deliberately carry DIFFERENT models so a summary
// cannot accidentally pass by showing one.
const STAFFING_VALUE = {
  v: 1,
  em: { 'claude-code': { model: 'example-model-a', effort: 'high' }, 'codex-cli': { model: 'example-model-b' } },
  tl: { 'claude-code': { model: 'example-model-a' }, 'codex-cli': { model: 'example-model-b' } },
  placement: { prefer_not: ['example-model-c'] },
  set_by: [
    { role: 'em', harness: 'claude-code', said: 'example pick', at: '2020-01-01T00:00:00.000Z' },
    { role: 'tl', harness: 'claude-code', said: 'example pick', at: '2020-01-01T00:00:00.000Z' },
  ],
};

test('ctm.staffing_defaults summarises the role models in words, never a field count', () => {
  const summary = shared.poolConfigValueSummary('ctm.staffing_defaults', STAFFING_VALUE);
  // The owner reads role → model(s); no field/items count and no epoch ms.
  assert.doesNotMatch(summary, /\d+\s*(?:field|item)s?/i, `no field/item count: ${summary}`);
  assert.doesNotMatch(summary, /set_by|placement/, `placement/set_by are not owner-facing values: ${summary}`);
  assert.doesNotMatch(summary, /[0-9]{13}/, 'no epoch ms is visible');
  assert.doesNotMatch(summary, /[{}"]/, 'no raw JSON punctuation is visible');
  // Both roles are named, and both harness models within each role are named.
  assert.match(summary, /TL example-model-a \/ example-model-b/);
  assert.match(summary, /EM example-model-a \/ example-model-b/);
  // TL is named before EM (the example order).
  assert.ok(summary.indexOf('TL ') < summary.indexOf('EM '), `TL precedes EM: ${summary}`);
});

test('staffing summary degrades to "default", and a role with no model is omitted', () => {
  assert.equal(shared.poolConfigValueSummary('ctm.staffing_defaults', {}), 'default');
  assert.equal(shared.poolConfigValueSummary('ctm.staffing_defaults', { v: 1, em: {}, tl: {}, placement: { prefer_not: [] }, set_by: [] }), 'default');
  assert.equal(shared.poolConfigValueSummary('ctm.staffing_defaults', { v: 1, em: { 'claude-code': { model: '' } }, tl: {} }), 'default');
  // Only TL set: EM is simply absent, never "EM default".
  assert.equal(shared.poolConfigValueSummary('ctm.staffing_defaults', { tl: { 'claude-code': { model: 'opus-5' } } }), 'TL opus-5');
  // Only EM set.
  assert.equal(shared.poolConfigValueSummary('ctm.staffing_defaults', { em: { 'codex-cli': { model: 'gpt-5' } } }), 'EM gpt-5');
});

test('the staffing summary also decodes a JSON *string* value (the settings store spelling)', () => {
  const asString = JSON.stringify(STAFFING_VALUE);
  const summary = shared.poolConfigValueSummary('ctm.staffing_defaults', asString);
  assert.doesNotMatch(summary, /\d+\s*(?:field|item)s?/i);
  assert.match(summary, /TL example-model-a \/ example-model-b/);
  assert.match(summary, /EM example-model-a \/ example-model-b/);
});

test('a non-object staffing value is not forced through the staffing reader', () => {
  // A number / boolean / array is not the staffing row shape — the ordinary scalar words apply.
  assert.equal(shared.poolConfigValueSummary('ctm.staffing_defaults', 16), '16');
  assert.equal(shared.poolConfigValueSummary('ctm.staffing_defaults', true), 'on');
  assert.equal(shared.poolConfigValueSummary('ctm.staffing_defaults', [{ model: 'x' }]), 'set');
});

test('an unlisted harness the file does not know is still named, never hidden', () => {
  const summary = shared.poolConfigValueSummary('ctm.staffing_defaults', {
    tl: { 'claude-code': { model: 'opus-5' }, 'some-future-cli': { model: 'future-model' } },
  });
  assert.equal(summary, 'TL opus-5 / future-model');
});

// ── the generic nested fallback (no field/item counts) ──────────────────────────────────────

test('a nested object/array in the generic "k v" summary reads "set"/"none", never a count', () => {
  const cases = [
    { a: { b: 1 } },
    { a: { b: { c: 2 } } },
    { a: [1, 2, 3] },
    { a: { b: 1 }, c: [], d: [1] },
    { a: 'x'.repeat(200), b: [1], c: { d: 1 } },
  ];
  for (const value of cases) {
    const summary = shared.poolConfigValueSummary('k', value);
    assert.doesNotMatch(summary, /\d+\s*(?:field|item)s?/i, `no field/item count for ${JSON.stringify(value)}: ${summary}`);
  }
  assert.equal(shared.poolConfigValueSummary('k', { a: 1, b: 2 }), 'a 1 · b 2');
  assert.equal(shared.poolConfigValueSummary('k', { a: { b: 1 }, c: [] }), 'a set · c none');
  // The top-level array shape has no owner-meaningful count either.
  assert.equal(shared.poolConfigValueSummary('k', [1, 2, 3]), 'set');
  assert.equal(shared.poolConfigValueSummary('k', []), 'none');
  // poolConfigScalarSummary is the source of the nested words.
  assert.equal(shared.poolConfigScalarSummary({ a: 1 }), 'set');
  assert.equal(shared.poolConfigScalarSummary({}), 'none');
  assert.equal(shared.poolConfigScalarSummary([1, 2]), 'set');
  assert.equal(shared.poolConfigScalarSummary([]), 'none');
});

test('a long staffing row summary drawn by a group never shows a field/item count', () => {
  const longSetBy = Array.from({ length: 40 }, (_, i) => ({ role: 'tl', harness: 'claude-code', said: 'x', at: i }));
  const reg = (key, value) => ({
    key, value, rev: 1, origin_instance_id: 'hub', override: 0, override_value: null,
    status: 'served', status_code: '', status_detail: '', updated_at: 'x',
  });
  const rows = shared.poolConfigRows({
    instanceId: 'hub',
    isHub: false,
    registers: [reg('ctm.staffing_defaults', { ...STAFFING_VALUE, set_by: longSetBy })],
  });
  const html = shared.poolConfigGroupsHtml(rows, { escape: escapeHtml });
  const text = html.replace(/<[^>]*>/g, ' ');
  assert.doesNotMatch(text, /\d+\s*(?:field|item)s?/i, `the group summary has no field/item count: ${text}`);
  assert.match(text, /Staffing defaults: TL example-model-a \/ example-model-b · EM example-model-a \/ example-model-b/);
});

// ── the word-boundary truncation ─────────────────────────────────────────────────────────────────

test('a summary longer than the cap is cut on a word boundary and ends with "…"', () => {
  // 20 keys of one word each: the joined text is far longer than POOL_CONFIG_JSON_MAX (60).
  const value = {};
  for (let i = 0; i < 20; i += 1) value['key' + i] = i;
  const summary = shared.poolConfigValueSummary('k', value);
  assert.ok(summary.length <= shared.POOL_CONFIG_JSON_MAX, `length ${summary.length} <= ${shared.POOL_CONFIG_JSON_MAX}`);
  assert.ok(summary.endsWith('…'), `ends with an ellipsis: ${summary}`);
  // Everything before the ellipsis is a whole prefix of the untruncated text cut at a space — never
  // mid-word.
  const full = Object.keys(value).sort().map((n) => n + ' ' + value[n]).join(' · ');
  const head = summary.slice(0, -1);
  assert.ok(full.startsWith(head), `a clean prefix: ${JSON.stringify(head)} of ${JSON.stringify(full)}`);
  assert.equal(full.charAt(head.length), ' ', 'the cut falls on a space, not inside a word');
  assert.doesNotMatch(summary, /……/, 'one ellipsis only');
});

test('poolConfigTruncateWords keeps a short string, cuts a long one at a space, hard-cuts an unbroken token', () => {
  assert.equal(shared.poolConfigTruncateWords('short', 60), 'short');
  assert.equal(shared.poolConfigTruncateWords('a'.repeat(60), 60), 'a'.repeat(60));
  const long = shared.poolConfigTruncateWords('alpha beta gamma delta epsilon zeta eta theta iota kappa lambda', 20);
  assert.ok(long.length <= 20 && long.endsWith('…'), `bounded, ends with an ellipsis: ${long}`);
  assert.equal(long, 'alpha beta gamma…');
  // No space at all: a hard cut, still bounded, still ends with the ellipsis.
  const unbroken = shared.poolConfigTruncateWords('z'.repeat(100), 10);
  assert.equal(unbroken, 'z'.repeat(9) + '…');
  // A non-finite / absent max falls back to the shared cap, never throws.
  assert.equal(shared.poolConfigTruncateWords('x', undefined), 'x');
  assert.equal(shared.poolConfigTruncateWords(null, 10), '');
});

// ── the credential chips ("This machine", never a raw instance id) ──────────────────────────

const SELF_ID = 'ctm-example-host-01-3456';

// A status group, as lib/pool-credentials.js status() publishes it: the self row FIRST, with an
// EMPTY displayName (which is why the raw id used to leak), then a swept member with a display name.
const CRED_GROUP = {
  groupId: 'google',
  label: 'Google accounts',
  shared: true,
  items: [{ itemKey: 'google:someone@example.com', label: 'someone@example.com' }],
  machines: [
    { instanceId: SELF_ID, displayName: '', state: 'using_shared', code: '', detail: '' },
    { instanceId: 'box-b', displayName: 'Example laptop', state: 'using_shared', code: '', detail: '' },
  ],
};

test('the self credential chip reads "This machine"; another machine its display name', () => {
  const html = shared.poolCredentialGroupHtml(CRED_GROUP, { escape: escapeHtml, selfInstanceId: SELF_ID });
  assert.match(html, /This machine: using shared/);
  assert.match(html, /Example laptop: using shared/);
  // No chip text carries an instance id shaped like ctm-<host>-<port>.
  const chipText = [...html.matchAll(/class="pool-cred-chip"[^>]*>([^<]*)</g)].map((m) => m[1]);
  assert.equal(chipText.length, 2);
  for (const text of chipText) {
    assert.doesNotMatch(text, /\bctm-[a-z0-9]+-\d{2,5}\b/i, `no raw instance id in "${text}"`);
  }
  // The raw id survives only in the data attribute (the wiring key), never in the visible text.
  assert.match(html, /data-pool-instance="ctm-example-host-01-3456"/);
});

test('poolCredentialChip names the self machine through the shared naming rule', () => {
  assert.equal(
    shared.poolCredentialChip({ instanceId: SELF_ID, displayName: '', state: 'using_shared', code: '' }, escapeHtml, '', SELF_ID),
    'This machine: using shared',
  );
  assert.equal(
    shared.poolCredentialChip({ instanceId: 'box-b', displayName: 'Box B', state: 'own_account', code: '' }, escapeHtml, '', SELF_ID),
    'Box B: own account',
  );
  // No self id threaded (the no-account fixtures' call): the fallback behaviour is unchanged.
  assert.equal(
    shared.poolCredentialChip({ instanceId: 'member-b', displayName: '', state: 'no_account', code: '' }, escapeHtml),
    'Unnamed machine: no account', // An unnamed peer never shows its id
  );
  // The shared rule itself: self wins over a display name; a named peer keeps its name.
  assert.equal(shared.poolMachineName({ instanceId: SELF_ID, displayName: 'ignored' }, SELF_ID), 'This machine');
  assert.equal(shared.poolMachineName({ instanceId: 'x', displayName: 'X Box' }), 'X Box');
  assert.equal(shared.poolMachineName({ instanceId: 'x', displayName: '' }), 'Unnamed machine');
});

test('a self chip that is also the account holder still reads "This machine"', () => {
  const group = {
    groupId: 'google', label: 'Google accounts', shared: true, items: [],
    machines: [
      { instanceId: SELF_ID, displayName: '', state: 'own_account', code: '', detail: '' },
      { instanceId: 'box-b', displayName: '', state: 'no_account', code: '', detail: '' },
    ],
  };
  const html = shared.poolCredentialGroupHtml(group, { escape: escapeHtml, selfInstanceId: SELF_ID });
  assert.match(html, /This machine: own account/);
  assert.match(html, /Unnamed machine: no account — turn on Share to use This machine's/); // Never the id
  assert.doesNotMatch(html, /ctm-example-host-01-3456:/, 'no visible raw-id chip');
});

test('the section threads its self id into the credential chips end to end', () => {
  const config = {
    instanceId: SELF_ID,
    isHub: true,
    registers: [{
      key: 'ctm.approval_blocklist_enabled', value: true,
      rev: 1, origin_instance_id: SELF_ID, override: 0, override_value: null, status: 'served', status_code: '', status_detail: '', updated_at: 'x',
    }],
  };
  const html = section.sharedConfigSectionHtml(
    { config, credentials: { groups: [CRED_GROUP], machineOnly: [] } },
    { escape: escapeHtml },
  );
  assert.match(html, /This machine: using shared/);
  assert.doesNotMatch(html, /ctm-example-host-01-3456: using shared/, 'the raw id is not a visible chip name');
  // With no config (credentials only) there is no self id to thread — the chip degrades to the host the
  // id names, never the id itself, and still never throws.
  const noConfig = section.sharedConfigSectionHtml(
    { config: null, credentials: { groups: [CRED_GROUP], machineOnly: [] } },
    { escape: escapeHtml },
  );
  assert.match(noConfig, /example-host-01: using shared/);
  assert.doesNotMatch(noConfig, /ctm-example-host-01-3456: using shared/);
});

test('the credential chip still escapes every interpolated value', () => {
  const group = {
    groupId: 'google', label: 'Google accounts', shared: true, items: [],
    machines: [
      { instanceId: 'box-a', displayName: '<img>', state: 'using_shared', code: '' },
      { instanceId: 'box-b', displayName: 'B', state: 'cant_use', code: 'machine_unreachable' },
    ],
  };
  // selfInstanceId names a machine NOT in the group, so the two chips render their own names (never
  // "This machine"), and each is escaped.
  const html = shared.poolCredentialGroupHtml(group, { escape: escapeHtml, selfInstanceId: 'hub' });
  assert.doesNotMatch(html, /<img>/);
  assert.match(html, /&lt;img&gt;: using shared/);
  assert.match(html, /B: can't use: can&#39;t reach it/);
});

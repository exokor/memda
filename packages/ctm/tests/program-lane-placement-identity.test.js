'use strict';

// @test-inputs: ../lib/program/placement.js ../lib/program/local-machine-identity.js ../lib/api/programs.js ../lib/api/programs/parts/02-handle-post.js ../lib/program/lane-create.js ../lib/api/usage-limit.js ../lib/usage-limit/adapters/index.js ../lib/usage-limit/current-service.js

// The charter machines
// allow-list (filter 5) and the LOCAL machine's placement identity. The regression this pins:
// `memda_program_lane_create` refused EVERY lane whose charter named the box
// (`no_feasible_machine` / `filtered: [{machine: '', reason: 'not_allowed'}]`), because the local
// candidate's `id` is `''` (the hub) while the charter writes host labels —
// `"machines": ["", "box-a", "laptop-b"]`.
//
// Tier: unit. `placeLane` is pure; `localMachineIdentity` is handed its readers; the one
// `localLaneMachine` case injects `probeAll`, so nothing shells out to `claude`/`codex`, no port is
// opened and no database is touched. (These cases used to live in tests/program-lane-create.test.js,
// which sits at its 1,500-line cap — lint/file-size.config.json.)

const assert = require('node:assert/strict');
const test = require('node:test');

const placement = require('../lib/program/placement');
const { localMachineIdentity } = require('../lib/program/local-machine-identity');
const programsApi = require('../lib/api/programs');
const laneCreate = require('../lib/program/lane-create');
// The reader falls back to the LEAF the api module's `configure()` writes — the same seam
// the boot wiring fills.
const usageLimitApi = require('../lib/api/usage-limit');

// A path string the caller hands in as `repoRoot` and the machine claims through `repos` — filter 4
// stays satisfied without a real checkout on disk.
const REPO = '/repo/prog-one';

/** The machine row lib/program/placement.js judges: the local box (`id: ''`), healthy, one harness. */
function machine(overrides = {}) {
  return {
    id: '',
    healthy: true,
    harnesses: { 'claude-code': { installed: true, authed: true } },
    repos: [REPO],
    sample: null,
    ...overrides,
  };
}

/** `placeLane` with the fields every case here holds constant. */
function place(input) {
  return placement.placeLane({ harness: 'claude-code', repoRoot: REPO, laneCounts: {}, ...input });
}

test('allow-list: a charter naming the box admits the local machine by name or instanceId', () => {
  const local = machine({ name: 'box-a', instanceId: 'ctm-box-a-3456' });

  const byName = place({ machines: [local], charter: { machines: ['box-a'] } });
  assert.equal(byName.chosen, '', 'the human-named box IS the local machine (id "")');
  assert.deepEqual(byName.filtered, [], 'and nothing was filtered out on the way');

  assert.equal(place({ machines: [local], charter: { machines: [' Box-A '] } }).chosen, '',
    'the charter is human input: surrounding whitespace is noise, and a name matches case-insensitively');

  assert.equal(place({ machines: [local], charter: { machines: ['ctm-box-a-3456'] } }).chosen, '',
    'the pool instance id (ctm-<host>-<port>, packages/shared/host-identity.js) is the other spelling a charter may carry');

  const other = place({ machines: [local], charter: { machines: ['laptop-b'] } });
  assert.equal(other.chosen, null, 'a charter naming a DIFFERENT machine still refuses this one');
  assert.deepEqual(other.filtered, [{ machine: '', reason: 'not_allowed' }]);

  assert.equal(place({ machines: [local], charter: { machines: [''] } }).chosen, '',
    "`''` is a NAME, not a blank: it is the hub and stays an allow-list of length 1");
  assert.equal(place({ machines: [local] }).chosen, '', 'an absent allow-list allows every machine');
});

test('localMachineIdentity: the readers answer at call time, and a missing answer leaves no field', () => {
  const readers = {
    instanceIdentityAccess: { getCachedInstanceId: () => 'ctm-box-a-3456' },
    machineSelfStore: { current: () => ({ displayName: 'box-a' }) },
  };
  assert.deepEqual(localMachineIdentity({ ...readers, hostname: 'never-reached' }),
    { instanceId: 'ctm-box-a-3456', name: 'box-a' });

  assert.deepEqual(
    localMachineIdentity({ ...readers, machineSelfStore: { current: () => ({ displayName: '' }) }, hostname: 'host-label' }),
    { instanceId: 'ctm-box-a-3456', name: 'host-label' },
    'a blank display name falls back to os.hostname() — the label the box is known by');

  // Readers that cannot answer (instance identity is null before `initDb`; a bare machine-self store)
  // are "unknown", never a licence to invent a value.
  assert.deepEqual(localMachineIdentity({
    instanceIdentityAccess: { getCachedInstanceId: () => null }, machineSelfStore: { current: () => ({}) }, hostname: '',
  }), {});
  assert.deepEqual(localMachineIdentity({ instanceIdentityAccess: {}, machineSelfStore: {}, hostname: '' }), {},
    'a reader that is not wired at all leaves its field off, exactly like one that answers nothing');
});

test('the identity leaf: the local machine carrying its readers chooses the box the charter names', () => {
  const local = machine({ ...localMachineIdentity({
    instanceIdentityAccess: { getCachedInstanceId: () => 'ctm-box-a-3456' },
    machineSelfStore: { current: () => ({ displayName: 'box-a' }) },
  }) });

  assert.equal(place({ machines: [local], charter: { machines: ['box-a'] } }).chosen, '');
  assert.equal(place({ machines: [local], charter: { machines: ['ctm-box-a-3456'] } }).chosen, '');
  assert.equal(place({ machines: [local], charter: { machines: ['laptop-b'] } }).chosen, null);
});

test('localLaneMachine: the local candidate carries the identity its readers give it, and nothing when they cannot answer', async () => {
  // The real probe spawns `claude`/`codex`; the override keeps this case hermetic (production passes none).
  const probeAll = async () => ({ 'claude-code': { signedIn: true, reason: '' }, codex: { signedIn: true, reason: '' } });

  const identified = await programsApi.localLaneMachine('/definitely/not/a/repo', {
    probeAll,
    instanceIdentityAccess: { getCachedInstanceId: () => 'ctm-box-a-3456' },
    machineSelfStore: { current: () => ({ displayName: 'box-a' }) },
  });
  assert.equal(identified.id, '', 'id stays "" — the local machine');
  assert.equal(identified.instanceId, 'ctm-box-a-3456');
  assert.equal(identified.name, 'box-a');

  const anonymous = await programsApi.localLaneMachine('/definitely/not/a/repo', {
    probeAll,
    instanceIdentityAccess: { getCachedInstanceId: () => null },
    machineSelfStore: { current: () => ({}) },
    hostname: '',
  });
  assert.equal('instanceId' in anonymous, false);
  assert.equal('name' in anonymous, false);
});

// ── A box + provider already on an open usage limit is skipped ──────────────────────────────────────
//
// `placeLane` gains two OPTIONAL inputs — `providerId` (the adapter id being placed) and
// `usageLimitEpisodes` (the LOCAL box's own `service.list()` rows, mapped to `{machineId, providerId,
// open}`). A candidate whose machine + provider match an OPEN episode is filtered with the named reason
// `usage_limit`, and when EVERY candidate is filtered the call reports "no candidate" the way it already
// does (`chosen: null` + the `filtered` rows) — never a silent fallback.
test('a box whose provider is on an open usage limit is filtered with reason `usage_limit`', () => {
  // An earlier version matched on the EMPTY id (`machineId:''` vs the hub's `id:''`) — exactly the
  // false positive seen in the field; an episode now names the hub by its instance id.
  const result = place({
    machines: [machine({ instanceId: 'ctm-hub-3456' })],
    providerId: 'claude-code',
    usageLimitEpisodes: [{ machineId: 'ctm-hub-3456', providerId: 'claude-code', open: true }],
  });
  assert.equal(result.chosen, null, 'the only candidate is excluded');
  assert.deepEqual(result.filtered, [{ machine: '', reason: 'usage_limit' }]);
});

test('a DIFFERENT provider, a closed episode, and a missing providerId all leave placement unchanged', () => {
  // Another provider on the same box does not exclude this one.
  assert.equal(place({
    machines: [machine()], providerId: 'claude-code',
    usageLimitEpisodes: [{ machineId: '', providerId: 'codex', open: true }],
  }).chosen, '');
  // A closed episode never excludes, even for the same provider.
  assert.equal(place({
    machines: [machine()], providerId: 'claude-code',
    usageLimitEpisodes: [{ machineId: '', providerId: 'claude-code', open: false }],
  }).chosen, '');
  // No providerId (or no episode list) => nothing is excluded, byte for byte as before.
  assert.equal(place({ machines: [machine()], usageLimitEpisodes: [{ machineId: '', providerId: 'claude-code', open: true }] }).chosen, '');
  assert.equal(place({ machines: [machine()], providerId: 'claude-code' }).chosen, '');
});

test('two machines — the limited one drops, the clean one is chosen', () => {
  // An earlier version matched the local candidate on the EMPTY id (`machineId:''` vs `id:''`) —
  // the same bug; the limited box now names itself by its instance id.
  const local = machine({ instanceId: 'ctm-hub-3456' });
  const other = machine({ id: 'box-a', instanceId: 'ctm-box-a-3456', name: 'box-a' });
  const result = place({
    machines: [local, other], providerId: 'claude-code',
    usageLimitEpisodes: [{ machineId: 'ctm-hub-3456', providerId: 'claude-code', open: true }],
  });
  assert.equal(result.chosen, 'box-a');
  assert.deepEqual(result.filtered, [{ machine: '', reason: 'usage_limit' }]);
});

// ── a successful turn end disproves a stale episode for placement ────────────────
//
// The episode is opened from a painted screen or
// a StopFailure, and a LATER successful `Stop` on the same provider is evidence the provider works here
// now. Such an episode no longer excludes the box — but it stays listed (`disprovedAtMs` is the served
// time), because its member session may still need a resume. A `StopFailure` is not a success.
test('an episode disproved by a later successful turn does not filter the box', () => {
  // The hub candidate answers to its instance id, so the episode really does name this box; the
  // later successful turn is what admits it, not a missing identity.
  const result = place({
    machines: [machine({ instanceId: 'ctm-hub-3456' })], providerId: 'claude-code',
    usageLimitEpisodes: [{ machineId: 'ctm-hub-3456', providerId: 'claude-code', open: true, disprovedAtMs: 1_700_000_000_000 }],
  });
  assert.equal(result.chosen, '', 'a disproved episode no longer excludes the box');
  assert.deepEqual(result.filtered, [], 'and nothing was filtered out on the way');

  // The predicate pins the rule: only a POSITIVE served time disproves; null/absent/0 keep today's skip.
  const reason = placement.usageLimitFilterReason;
  assert.equal(reason({ id: '', instanceId: 'ctm-hub-3456' }, 'claude-code', [{ machineId: 'ctm-hub-3456', providerId: 'claude-code', disprovedAtMs: 1 }]), null);
  assert.equal(reason({ id: '', instanceId: 'ctm-hub-3456' }, 'claude-code', [{ machineId: 'ctm-hub-3456', providerId: 'claude-code', disprovedAtMs: null }]), 'usage_limit');
  assert.equal(reason({ id: '', instanceId: 'ctm-hub-3456' }, 'claude-code', [{ machineId: 'ctm-hub-3456', providerId: 'claude-code' }]), 'usage_limit');
  assert.equal(reason({ id: '', instanceId: 'ctm-hub-3456' }, 'claude-code', [{ machineId: 'ctm-hub-3456', providerId: 'claude-code', disprovedAtMs: 0 }]), 'usage_limit');
});

test('lane-create keeps disprovedAtMs, so a disproved episode does not skip the box', () => {
  const episode = {
    key: 'ep-1', machineId: 'ctm-hub-3456', providerId: 'claude-code', accountLabel: 'Account 1', limitKind: 'weekly',
    resetsAtMs: 1_800_000_000_000, resetDisplay: '', sessions: [], disprovedAtMs: 1_700_000_000_000,
  };
  usageLimitApi.configure({ usageLimitService: { list: () => [episode] } });
  try {
    const inputs = laneCreate.placementUsageLimitInputs({}, 'claude-code');
    assert.deepEqual(inputs.usageLimitEpisodes, [
      { machineId: 'ctm-hub-3456', providerId: 'claude-code', open: true, disprovedAtMs: 1_700_000_000_000 },
    ], 'the reader keeps the served time so placement can honour it');
    assert.equal(place({ machines: [machine({ instanceId: 'ctm-hub-3456' })], ...inputs }).chosen, '',
      'the local box is admitted because the episode was disproved by a later turn');
  } finally {
    usageLimitApi.configure(); // restore: the module is unconfigured again for the next case
  }
});

test('the predicate is exported and matches on machineId + providerId alone', () => {
  const reason = placement.usageLimitFilterReason;
  assert.equal(typeof reason, 'function');
  assert.equal(placement.FILTER_REASONS.USAGE_LIMIT, 'usage_limit');
  // An earlier version matched on the EMPTY id (`machineId:''` vs `id:''`) — the same bug;
  // the hub candidate answers to its instance id and the episode names that same box.
  assert.equal(reason({ id: '', instanceId: 'ctm-hub-3456' }, 'claude-code', [{ machineId: 'ctm-hub-3456', providerId: 'claude-code' }]), 'usage_limit');
  assert.equal(reason({ id: '' }, '', [{ machineId: '', providerId: 'claude-code' }]), null, 'no providerId → no guess');
  assert.equal(reason({ id: 'box-a' }, 'claude-code', [{ machineId: '', providerId: 'claude-code' }]), null, 'different box');
});

// ── lane-create fills those two inputs itself ───────────────────────────────────────────────────────
//
// The placement inputs above stay optional, so `createLane` is what must produce them: it reads the
// LOCAL box's own `service.list()` rows and derives the provider id from the lane's HARNESS. With
// nothing injected it goes through lib/usage-limit/current-service.js — the leaf lib/api/usage-limit.js
// `configure()` writes, which is what the boot wiring fills with `S.usageLimitService`
// (server/init/03.js) — so the rule holds on the real
// path and not only for a caller that already had the rows. The local machine row's id is `''`
// (`localLaneMachine`), which is the machineId the reader stamps on every row.
test('the lane harness -> adapter id mapping is the registry\'s, and an unknown harness maps to nothing', () => {
  assert.equal(laneCreate.usageLimitProviderIdForHarness('claude-code'), 'claude-code');
  assert.equal(laneCreate.usageLimitProviderIdForHarness('codex-cli'), 'codex',
    'the lane harness `codex-cli` runs the `codex` usage-limit adapter');
  assert.equal(laneCreate.usageLimitProviderIdForHarness('gemini'), '', 'a harness with no adapter excludes nothing');
  assert.equal(laneCreate.usageLimitProviderIdForHarness(''), '');
  assert.equal(laneCreate.usageLimitProviderIdForHarness(undefined), '');
});

test('with no configured service the reader reports no episodes and placement answers unchanged', () => {
  const inputs = laneCreate.placementUsageLimitInputs({}, 'claude-code');
  assert.deepEqual(inputs, { providerId: 'claude-code', usageLimitEpisodes: [] });
  assert.equal(place({ machines: [machine()], ...inputs }).chosen, '');
});

test('lane-create reads the configured service and the local box is skipped on its open episode', () => {
  // One OPEN episode for THIS box's provider, in the service's own `list()` shape. An earlier
  // version matched on the EMPTY id (`machineId:''` vs `id:''`) — the same bug; the row carries the
  // box's own instance id.
  const episode = {
    key: 'ep-1', machineId: 'ctm-hub-3456', providerId: 'claude-code', accountLabel: 'Account 1', limitKind: 'weekly',
    resetsAtMs: 1_800_000_000_000, resetDisplay: '', sessions: [],
  };
  usageLimitApi.configure({ usageLimitService: { list: () => [episode] } });
  try {
    const inputs = laneCreate.placementUsageLimitInputs({}, 'claude-code');
    assert.deepEqual(inputs, {
      providerId: 'claude-code',
      usageLimitEpisodes: [{ machineId: 'ctm-hub-3456', providerId: 'claude-code', open: true }],
    }, 'the service row keeps the box id it names and reads as open');

    const refused = place({ machines: [machine({ instanceId: 'ctm-hub-3456' })], ...inputs });
    assert.equal(refused.chosen, null, 'the local box is the only candidate and it sits on the limit');
    assert.deepEqual(refused.filtered, [{ machine: '', reason: 'usage_limit' }]);
  } finally {
    usageLimitApi.configure(); // restore: the module is unconfigured again for the next case
  }
});

test('an unreadable service is "no limits" — never an invented exclusion', () => {
  usageLimitApi.configure({ usageLimitService: { list: () => { throw new Error('boom'); } } });
  try {
    const inputs = laneCreate.placementUsageLimitInputs({}, 'claude-code');
    assert.deepEqual(inputs.usageLimitEpisodes, []);
    assert.equal(place({ machines: [machine()], ...inputs }).chosen, '');
  } finally {
    usageLimitApi.configure();
  }
});

test('an injected list (and provider) wins over the service', () => {
  usageLimitApi.configure({ usageLimitService: { list: () => [{ providerId: 'claude-code' }] } });
  try {
    // The injected half is authoritative: an empty list excludes nothing even though the service
    // reports an open claude-code episode, and the named provider id is used as given.
    const inputs = laneCreate.placementUsageLimitInputs({ usageLimitEpisodes: [], usageLimitProviderId: 'codex' }, 'claude-code');
    assert.deepEqual(inputs, { providerId: 'codex', usageLimitEpisodes: [] });
    assert.equal(place({ machines: [machine()], ...inputs }).chosen, '');
  } finally {
    usageLimitApi.configure();
  }
});

// ── Placement compares the EPISODE'S OWN machine identity ───────────────────────────────────────────
//
// The incident: the local hub's placement `id` is
// `''`, the reader stamped the caller default `''` on EVERY episode row, and `machine.id === one.machineId`
// therefore read `'' === ''` — filtering the only candidate for ANY episode, including one whose real box
// was unknown or another machine. The fix carries the box id on the row and compares an identity SET; `''`
// and the store's `unknown` name no box and never exclude. Placeholder ids only, never a real hostname.
const HUB_INSTANCE = 'ctm-hub-3456';
const BOX_A_INSTANCE = 'ctm-box-a-3456';

test('the hub episode names the hub by its instance id, and the hub candidate matches it (true positive kept)', () => {
  // The hub candidate's `id` stays ''; its instance id is the identity the episode names.
  const hub = machine({ instanceId: HUB_INSTANCE });
  const result = place({
    machines: [hub], providerId: 'claude-code',
    usageLimitEpisodes: [{ machineId: HUB_INSTANCE, providerId: 'claude-code', open: true }],
  });
  assert.equal(result.chosen, null, 'the hub candidate answers to the instance id the episode names');
  assert.deepEqual(result.filtered, [{ machine: '', reason: 'usage_limit' }]);
});

test('the same hub episode does NOT filter a different box', () => {
  const boxA = machine({ id: 'box-a', instanceId: BOX_A_INSTANCE, name: 'box-a' });
  assert.equal(place({
    machines: [boxA], providerId: 'claude-code',
    usageLimitEpisodes: [{ machineId: HUB_INSTANCE, providerId: 'claude-code', open: true }],
  }).chosen, 'box-a', "the episode is the hub's, not box-a's");
});

test('an episode naming no box (empty or `unknown`) never filters, whatever the candidate carries', () => {
  const hub = machine({ instanceId: HUB_INSTANCE });
  const boxA = machine({ id: 'box-a', instanceId: BOX_A_INSTANCE, name: 'box-a' });
  for (const machineId of ['', 'unknown']) {
    const episodes = [{ machineId, providerId: 'claude-code', open: true }];
    assert.equal(place({ machines: [hub], providerId: 'claude-code', usageLimitEpisodes: episodes }).chosen, '',
      'the hub is never excluded by an identity-less episode');
    assert.equal(place({ machines: [boxA], providerId: 'claude-code', usageLimitEpisodes: episodes }).chosen, 'box-a',
      'nor is box-a');
  }
  // A candidate with NO id and NO instanceId has no identity to match: it is never filtered either.
  assert.equal(place({
    machines: [machine()], providerId: 'claude-code',
    usageLimitEpisodes: [{ machineId: HUB_INSTANCE, providerId: 'claude-code', open: true }],
  }).chosen, '', 'a candidate the reader could not name is never excluded');
});

test("readUsageLimitEpisodes keeps each row's OWN machineId, falling back to deps.machineId only when the row has none", () => {
  const rows = [
    { machineId: BOX_A_INSTANCE, providerId: 'claude-code', open: true },
    { machineId: '', providerId: 'codex', open: true },
    { machineId: 'unknown', providerId: 'claude-code', open: true },
    { providerId: 'claude-code', open: true },
  ];
  assert.deepEqual(laneCreate.readUsageLimitEpisodes({ usageLimitEpisodes: rows }), [
    { machineId: BOX_A_INSTANCE, providerId: 'claude-code', open: true },
    { machineId: '', providerId: 'codex', open: true },
    { machineId: '', providerId: 'claude-code', open: true },
    { machineId: '', providerId: 'claude-code', open: true },
  ], 'no deps.machineId: a row with its own id keeps it; a row with none is "" — never an invented exclusion');
  assert.deepEqual(laneCreate.readUsageLimitEpisodes({ usageLimitEpisodes: rows, machineId: HUB_INSTANCE }), [
    { machineId: BOX_A_INSTANCE, providerId: 'claude-code', open: true },
    { machineId: HUB_INSTANCE, providerId: 'codex', open: true },
    { machineId: HUB_INSTANCE, providerId: 'claude-code', open: true },
    { machineId: HUB_INSTANCE, providerId: 'claude-code', open: true },
  ], "a row with its own id still wins over the caller default, which fills only the rows that name nothing");
});

test('lane-create reads the configured service and keeps the episode\'s own box id', () => {
  // A service row that carries its OWN machine id is passed through untouched.
  usageLimitApi.configure({ usageLimitService: { list: () => [{
    key: 'ep-1', machineId: HUB_INSTANCE, providerId: 'claude-code', open: true,
  }] } });
  try {
    const inputs = laneCreate.placementUsageLimitInputs({}, 'claude-code');
    assert.deepEqual(inputs, {
      providerId: 'claude-code',
      usageLimitEpisodes: [{ machineId: HUB_INSTANCE, providerId: 'claude-code', open: true }],
    }, "the row's own machine id rides through to placement");
    assert.equal(place({ machines: [machine({ instanceId: HUB_INSTANCE })], ...inputs }).chosen, null,
      'and the hub candidate it names is the one filtered');
  } finally {
    usageLimitApi.configure();
  }
});

// ── The refusal carries the episode's facts ─────────────────────────────────────────────────────────
//
// The incident: a refusal reported only
// `{machine, reason:'usage_limit'}`, so the false episode was undiagnosable. The fix adds the additive
// `usageLimit` array and, only when EVERY filtered row is `usage_limit`, an evidence line — while
// `filtered` itself stays byte-for-byte what callers already pinned. The rows below carry a raw
// `identityRef` and session ids on purpose: neither survives into the serialized refusal.

/** One `service.list()` row for the hub, carrying the private fields the refusal must NOT copy. */
function servedHubEpisode(overrides = {}) {
  return {
    key: 'ep-1', machineId: HUB_INSTANCE, providerId: 'claude-code', providerLabel: 'Claude Code',
    accountKey: '2', accountLabel: 'Account 2', identityRef: 'raw-identity-ref', limitKind: 'weekly',
    resetsAtMs: 1_800_000_000_000, resetDisplay: '', confirmedAt: 1_700_000_000_000,
    confirmAgeMs: 12 * 60 * 1000, openedAt: 1_699_998_000_000,
    sessions: [{ ctmSessionId: 'sess-secret-1' }, { ctmSessionId: 'sess-secret-2' }],
    ...overrides,
  };
}

const REFUSAL_NOW_MS = 1_700_001_000_000;

test('an all-usage_limit refusal carries the eight evidence keys and leaks no identity', () => {
  const row = servedHubEpisode();
  const machines = [machine({ instanceId: HUB_INSTANCE })];
  const inputs = laneCreate.placementUsageLimitInputs({ usageLimitEpisodes: [row] }, 'claude-code');
  const placement = place({ machines, ...inputs });
  assert.equal(placement.chosen, null, 'the hub sits on the limit');
  const error = laneCreate.noFeasibleMachineRefusal(placement, { usageLimitEpisodes: [row] }, 'claude-code', machines, () => new Date(REFUSAL_NOW_MS));

  assert.equal(error.code, 'no_feasible_machine');
  // `filtered` is exactly the earlier shape, unchanged by the additive evidence.
  assert.deepEqual(error.filtered, [{ machine: '', reason: 'usage_limit' }]);
  // Exactly the eight contracted keys, in the served order.
  assert.deepEqual(Object.keys(error.usageLimit[0]), ['machine', 'episodeKey', 'providerId', 'limitKind', 'resetsAtMs', 'ageMs', 'memberCount', 'confirmAgeMs']);
  const [evidence] = error.usageLimit;
  assert.equal(evidence.machine, '', "the filtered row's machine");
  assert.equal(evidence.episodeKey, 'ep-1');
  assert.equal(evidence.providerId, 'claude-code');
  assert.equal(evidence.limitKind, 'weekly');
  assert.equal(evidence.resetsAtMs, 1_800_000_000_000);
  assert.equal(evidence.ageMs, REFUSAL_NOW_MS - 1_699_998_000_000, "ageMs counts from the episode's open time");
  assert.equal(evidence.memberCount, 2, 'memberCount is the session COUNT, never the ids');
  assert.equal(evidence.confirmAgeMs, 12 * 60 * 1000);
  for (const value of Object.values(evidence)) {
    assert.ok(typeof value === 'string' || value === null || Number.isFinite(value), `every evidence value is a string, null or a finite number: ${String(value)}`);
  }
  // No raw identity ref, account key/label or session id anywhere in the serialized refusal.
  const serialized = JSON.stringify({ code: error.code, message: error.message, filtered: error.filtered, usageLimit: error.usageLimit });
  for (const secret of ['raw-identity-ref', 'identityRef', 'accountKey', 'accountLabel', 'Account 2', 'sess-secret-1', 'sess-secret-2']) {
    assert.equal(serialized.includes(secret), false, `the refusal never serializes ${secret}`);
  }
  // The message keeps the pinned prefix and names the provider and the limit kind.
  assert.match(error.message, /^No machine can host this lane/);
  assert.match(error.message, /claude-code/);
  assert.match(error.message, /weekly/);

  // Only an episode that ACTUALLY filtered placement is evidence. A closed episode
  // (`open === false`) and one disproved by a later successful turn (`disprovedAtMs > 0`) never excluded
  // the box (lib/program/placement.js#usageLimitFilterReason), so neither may be named as the reason.
  const withNoise = laneCreate.noFeasibleMachineRefusal(placement, {
    usageLimitEpisodes: [
      servedHubEpisode({ key: 'ep-open' }),
      servedHubEpisode({ key: 'ep-closed', open: false }),
      servedHubEpisode({ key: 'ep-disproved', disprovedAtMs: 1_700_000_500_000 }),
    ],
  }, 'claude-code', machines, () => new Date(REFUSAL_NOW_MS));
  assert.deepEqual(withNoise.usageLimit.map((one) => one.episodeKey), ['ep-open'],
    'only the episode that actually filtered the box is listed as evidence');
});

test('a mixed-reason refusal keeps the exact old message and carries no usageLimit', () => {
  const row = servedHubEpisode();
  const machines = [machine({ instanceId: HUB_INSTANCE }), machine({ id: 'box-x', healthy: false })];
  const inputs = laneCreate.placementUsageLimitInputs({ usageLimitEpisodes: [row] }, 'claude-code');
  const placement = place({ machines, ...inputs });
  assert.equal(placement.chosen, null, 'both candidates are filtered — one on the limit, one unhealthy');
  assert.deepEqual(placement.filtered, [
    { machine: '', reason: 'usage_limit' },
    { machine: 'box-x', reason: 'unhealthy' },
  ]);
  const error = laneCreate.noFeasibleMachineRefusal(placement, { usageLimitEpisodes: [row] }, 'claude-code', machines, () => new Date(REFUSAL_NOW_MS));
  assert.equal(error.message, 'No machine can host this lane.', 'a mixed refusal keeps today\'s byte-exact message');
  assert.equal('usageLimit' in error, false, 'and asks nothing about a limit it cannot attribute to every candidate');
  assert.deepEqual(error.filtered, [
    { machine: '', reason: 'usage_limit' },
    { machine: 'box-x', reason: 'unhealthy' },
  ]);
});

test('an all-usage_limit refusal with no readable episode row falls back to the plain message', () => {
  const machines = [machine({ instanceId: HUB_INSTANCE })];
  const placement = place({ machines, providerId: 'claude-code', usageLimitEpisodes: [{ machineId: HUB_INSTANCE, providerId: 'claude-code', open: true }] });
  assert.equal(placement.chosen, null);
  // The seam answers nothing (an injected empty list), so there is no row to name — never an invented one.
  const error = laneCreate.noFeasibleMachineRefusal(placement, { usageLimitEpisodes: [] }, 'claude-code', machines, () => new Date(REFUSAL_NOW_MS));
  assert.equal(error.message, 'No machine can host this lane.');
  assert.equal('usageLimit' in error, false);
  assert.deepEqual(error.filtered, [{ machine: '', reason: 'usage_limit' }], 'the filtered rows are still passed through');
});

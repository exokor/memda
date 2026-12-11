'use strict';

// Part of launch-environment-host-carried-adoption.
//
// The derivation table, the receipt cross-check and the 200-iteration seeded property that
//        no input combination ever yields state 'unknown'.
// The three session fields adoption writes, plus a structural check that server.js no longer
//        freezes the legacy `'captured-empty' : 'unknown'` stamp.
// The projector's launchEnvironment.reason branches (behaviour through the runtime service, whose
//        getSessionInfo is not exported).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { LAUNCH_ENV_RULE, LAUNCH_ENV_STATES, LAUNCH_ENV_REASONS } = require('../lib/launch-environment');
const { deriveAdoptedLaunchEnvironment, ADOPTION_SOURCES } = require('../lib/adopted-launch-environment');

const ROOTS = Object.freeze({ HOME: '/roots/home', CODEX_HOME: '/roots/codex' });
const LEAD = { agentRole: undefined, agentType: 'claude' };
const record = (state, values, reason = null) => ({ rule: LAUNCH_ENV_RULE, state, values, reason });
const recipe = (sourceEnvironmentReference) => (sourceEnvironmentReference === undefined
  ? null : { sourceEnvironmentReference });

// The seven keys of the contract, so a row can never assert a shape the contract does not have.
function assertContract(result) {
  assert.deepEqual(Object.keys(result).sort(),
    ['fromRule', 'mismatch', 'overrides', 'reason', 'source', 'state'].sort());
  assert.equal(LAUNCH_ENV_STATES.includes(result.state), true, `state ${result.state} is not a launch-env state`);
  assert.notEqual(result.state, 'unknown', 'adoption never assigns unknown');
  assert.equal(result.reason === null, result.state !== 'unavailable', 'reason is non-null iff unavailable');
  if (result.reason !== null) assert.equal(LAUNCH_ENV_REASONS.includes(result.reason), true, `unlisted reason ${result.reason}`);
  assert.equal(ADOPTION_SOURCES.includes(result.source), true, `unlisted source ${result.source}`);
  assert.equal([1, LAUNCH_ENV_RULE].includes(result.fromRule), true, `unlisted fromRule ${result.fromRule}`);
  assert.equal(Object.isFrozen(result.overrides), true, 'overrides is frozen');
  return result;
}

test('R1..R6: the derivation table, first match wins', () => {
  const rows = [
    { name: 'R1 record captured with values + roots merge', input: { launchEnvironment: record('captured', { FOO: 'x' }),
      modelStorageRoots: ROOTS, recipe: recipe('private-owner-required'), ...LEAD },
      expect: { state: 'captured', reason: null, source: 'host-record', fromRule: LAUNCH_ENV_RULE,
        overrides: { HOME: '/roots/home', CODEX_HOME: '/roots/codex', FOO: 'x' }, mismatch: null } },
    { name: 'R1 record captured-empty', input: { launchEnvironment: record('captured-empty', {}),
      modelStorageRoots: ROOTS, recipe: recipe('captured-empty'), ...LEAD },
      expect: { state: 'captured-empty', reason: null, source: 'host-record', fromRule: LAUNCH_ENV_RULE,
        overrides: { ...ROOTS }, mismatch: null } },
    // The converter table enumerates rules, so a record written under rule 1 is handled, not refused.
    { name: 'R1 record under rule 1 is handled, never unknown', input: { launchEnvironment: { rule: 1, state: 'captured-empty', values: {}, reason: null },
      modelStorageRoots: {}, recipe: null, ...LEAD },
      expect: { state: 'captured-empty', reason: null, source: 'host-record', fromRule: 1, overrides: {}, mismatch: null } },
    ...LAUNCH_ENV_REASONS.map((reason) => ({ name: `R2 record unavailable (${reason})`,
      input: { launchEnvironment: record('unavailable', null, reason), modelStorageRoots: ROOTS,
        recipe: recipe('private-owner-required'), ...LEAD },
      expect: { state: 'unavailable', reason, source: 'host-record-unavailable', fromRule: LAUNCH_ENV_RULE,
        overrides: { ...ROOTS }, mismatch: null } })),
    { name: 'R3 legacy captured-empty receipt -> captured-empty', input: { launchEnvironment: undefined,
      modelStorageRoots: ROOTS, recipe: recipe('captured-empty'), ...LEAD },
      expect: { state: 'captured-empty', reason: null, source: 'legacy-recipe', fromRule: 1, overrides: { ...ROOTS }, mismatch: null } },
    { name: 'R4 legacy private-owner-required for a claude lead -> captured-empty, reinterpreted',
      input: { launchEnvironment: null, modelStorageRoots: ROOTS, recipe: recipe('private-owner-required'),
        agentRole: undefined, agentType: 'claude' },
      expect: { state: 'captured-empty', reason: null, source: 'legacy-reinterpreted', fromRule: 1, overrides: { ...ROOTS }, mismatch: null } },
    { name: 'R4 legacy private-owner-required for a codex lead -> captured-empty, reinterpreted',
      input: { launchEnvironment: null, modelStorageRoots: ROOTS, recipe: recipe('private-owner-required'),
        agentRole: 'lead', agentType: 'codex' },
      expect: { state: 'captured-empty', reason: null, source: 'legacy-reinterpreted', fromRule: 1, overrides: { ...ROOTS }, mismatch: null } },
    { name: 'R3 wins over R4 for a worker with a captured-empty receipt', input: { launchEnvironment: undefined,
      modelStorageRoots: {}, recipe: recipe('captured-empty'), agentRole: 'worker', agentType: 'codex' },
      expect: { state: 'captured-empty', reason: null, source: 'legacy-recipe', fromRule: 1, overrides: {}, mismatch: null } },
    { name: 'R5 legacy private-owner-required for a worker -> unavailable', input: { launchEnvironment: null,
      modelStorageRoots: ROOTS, recipe: recipe('private-owner-required'), agentRole: 'worker', agentType: 'claude' },
      expect: { state: 'unavailable', reason: 'legacy_worker_private_env', source: 'legacy-worker', fromRule: 1,
        overrides: { ...ROOTS }, mismatch: null } },
    // A shell is not a lead, so that row never claims it: the receipt alone decides which rule applies.
    { name: 'R5 legacy private-owner-required with agentType shell -> unavailable', input: { launchEnvironment: null,
      modelStorageRoots: {}, recipe: recipe('private-owner-required'), agentRole: undefined, agentType: 'shell' },
      expect: { state: 'unavailable', reason: 'legacy_worker_private_env', source: 'legacy-worker', fromRule: 1, overrides: {}, mismatch: null } },
    { name: 'R6 no recipe -> legacy_no_receipt', input: { launchEnvironment: null, modelStorageRoots: ROOTS,
      recipe: null, ...LEAD },
      expect: { state: 'unavailable', reason: 'legacy_no_receipt', source: 'legacy-no-receipt', fromRule: 1,
        overrides: { ...ROOTS }, mismatch: null } },
    { name: 'R6 recipe without a source environment reference -> legacy_no_receipt',
      input: { launchEnvironment: null, modelStorageRoots: {}, recipe: { id: 'recipe-1' }, ...LEAD },
      expect: { state: 'unavailable', reason: 'legacy_no_receipt', source: 'legacy-no-receipt', fromRule: 1, overrides: {}, mismatch: null } },
    { name: 'R3 wins over R4 for a shell too: the receipt proves the empty set', input: { launchEnvironment: null,
      modelStorageRoots: {}, recipe: recipe('captured-empty'), ...LEAD, agentType: 'shell' },
      expect: { state: 'captured-empty', reason: null, source: 'legacy-recipe', fromRule: 1, overrides: {}, mismatch: null } },
    { name: 'a rule newer than this reader has no record: the legacy rows decide',
      input: { launchEnvironment: { rule: LAUNCH_ENV_RULE + 1, state: 'captured', values: { FOO: 'x' }, reason: null },
        modelStorageRoots: {}, recipe: null, ...LEAD },
      expect: { state: 'unavailable', reason: 'legacy_no_receipt', source: 'legacy-no-receipt', fromRule: 1, overrides: {}, mismatch: null } },
    { name: 'a record whose declared state disagrees with a re-capture has no record',
      input: { launchEnvironment: { rule: LAUNCH_ENV_RULE, state: 'captured', values: {}, reason: null },
        modelStorageRoots: {}, recipe: recipe('captured-empty'), ...LEAD },
      expect: { state: 'captured-empty', reason: null, source: 'legacy-recipe', fromRule: 1, overrides: {}, mismatch: null } },
    { name: 'a malformed record has no record', input: { launchEnvironment: { rule: '2', state: 'captured', values: { FOO: 'x' } },
      modelStorageRoots: {}, recipe: recipe('captured-empty'), ...LEAD },
      expect: { state: 'captured-empty', reason: null, source: 'legacy-recipe', fromRule: 1, overrides: {}, mismatch: null } },
  ];
  for (const row of rows) {
    const result = assertContract(deriveAdoptedLaunchEnvironment(row.input));
    assert.equal(result.state, row.expect.state, `${row.name}: state`);
    assert.equal(result.reason, row.expect.reason, `${row.name}: reason`);
    assert.equal(result.source, row.expect.source, `${row.name}: source`);
    assert.equal(result.fromRule, row.expect.fromRule, `${row.name}: fromRule`);
    assert.deepEqual(result.overrides, row.expect.overrides, `${row.name}: overrides`);
    assert.deepEqual(result.mismatch, row.expect.mismatch, `${row.name}: mismatch`);
  }
});

test('the receipt is cross-checked, never authoritative', () => {
  const disagreeing = [
    { launchEnvironment: record('captured', { FOO: 'x' }), recipe: recipe('captured-empty'),
      expect: { receipt: 'captured-empty', record: 'captured' } },
    { launchEnvironment: record('captured-empty', {}), recipe: recipe('private-owner-required'),
      expect: { receipt: 'private-owner-required', record: 'captured-empty' } },
    // A receipt CTM never writes (not one of the two rule values) is still a disagreement, and the host
    // record still wins: it holds the bytes the child received.
    { launchEnvironment: record('captured', { FOO: 'x' }), recipe: recipe('something-else'),
      expect: { receipt: 'something-else', record: 'captured' } },
  ];
  for (const row of disagreeing) {
    const result = assertContract(deriveAdoptedLaunchEnvironment({ launchEnvironment: row.launchEnvironment,
      modelStorageRoots: ROOTS, recipe: row.recipe, ...LEAD }));
    assert.equal(result.state, row.launchEnvironment.state, 'the host record wins the disagreement');
    assert.deepEqual(result.overrides.FOO, row.launchEnvironment.values.FOO);
    assert.deepEqual(result.mismatch, row.expect);
  }
  // Agreement (and an absent receipt, which carries no claim) is not a mismatch.
  for (const recipeRef of ['private-owner-required', undefined]) {
    assert.equal(assertContract(deriveAdoptedLaunchEnvironment({ launchEnvironment: record('captured', { FOO: 'x' }),
      modelStorageRoots: ROOTS, recipe: recipe(recipeRef), ...LEAD })).mismatch, null, `captured + ${recipeRef}`);
  }
  assert.equal(assertContract(deriveAdoptedLaunchEnvironment({ launchEnvironment: record('captured-empty', {}),
    modelStorageRoots: ROOTS, recipe: recipe('captured-empty'), ...LEAD })).mismatch, null);
});

test('200 seeded combinations never yield unknown and never alias their input', () => {
  // A tiny LCG so a failure reproduces from the fixed seed; the drawn values come from a fixed
  // vocabulary, not random strings.
  let entropy = 0x1a0e0026 >>> 0;
  const next = () => { entropy = (Math.imul(entropy, 1664525) + 1013904223) >>> 0; return entropy / 0x100000000; };
  const pick = (values) => values[Math.floor(next() * values.length) % values.length];
  const records = [
    undefined, null, 'not-an-object', { rule: LAUNCH_ENV_RULE }, { rule: 0, state: 'captured', values: {}, reason: null },
    record('captured', { FOO: 'x' }), record('captured', {}), record('captured-empty', {}),
    record('captured', { FOO: 'x\0y' }), record('captured', Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`K${i}`, 'v']))),
    { rule: LAUNCH_ENV_RULE, state: 'captured', values: null, reason: null },
    ...LAUNCH_ENV_REASONS.map((reason) => record('unavailable', null, reason)),
  ];
  const recipes = [null, recipe('captured-empty'), recipe('private-owner-required'), recipe('other'), { id: 'x' }];
  const rootSets = [{}, { HOME: '/h' }, ROOTS];
  const roles = [undefined, 'worker', 'lead'];
  const types = ['claude', 'codex', 'shell', 'memda', undefined];
  for (let iteration = 0; iteration < 200; iteration += 1) {
    const launchEnvironment = pick(records);
    const modelStorageRoots = pick(rootSets);
    const rootsSnapshot = { ...modelStorageRoots };
    const result = assertContract(deriveAdoptedLaunchEnvironment({ launchEnvironment,
      modelStorageRoots, recipe: pick(recipes), agentRole: pick(roles), agentType: pick(types) }));
    // The adapter's storage roots are never dropped or mutated, and the record's values never alias.
    for (const key of Object.keys(rootsSnapshot)) assert.equal(result.overrides[key], rootsSnapshot[key], `${iteration}: root ${key}`);
    assert.deepEqual(modelStorageRoots, rootsSnapshot, `${iteration}: the input roots object is untouched`);
    assert.notEqual(result.overrides, modelStorageRoots, `${iteration}: overrides is a NEW object`);
    if (launchEnvironment && typeof launchEnvironment === 'object'
        && launchEnvironment.rule === LAUNCH_ENV_RULE && launchEnvironment.state === 'captured') {
      assert.notEqual(result.overrides, launchEnvironment.values, `${iteration}: overrides never aliases the record values`);
    }
  }
});

test('adoption writes the three session fields for every shape of source', () => {
  // The mapping server.js performs, as a pure function of the helper -- record present, legacy lead
  // stamp, legacy worker stamp, no stamp at all.
  const adopt = (input) => {
    const session = { _launchEnvOverrides: input.modelStorageRoots || {} };
    const derived = deriveAdoptedLaunchEnvironment(input);
    session._launchEnvOverrides = derived.overrides;
    session._launchEnvOverridesCaptureState = derived.state;
    session._launchEnvUnavailableReason = derived.reason;
    return session;
  };
  const hostRecord = adopt({ launchEnvironment: record('captured', { FOO: 'x' }), modelStorageRoots: ROOTS,
    recipe: recipe('private-owner-required'), ...LEAD });
  assert.deepEqual(hostRecord._launchEnvOverrides, { HOME: '/roots/home', CODEX_HOME: '/roots/codex', FOO: 'x' });
  assert.equal(hostRecord._launchEnvOverridesCaptureState, 'captured');
  assert.equal(hostRecord._launchEnvUnavailableReason, null);
  assert.equal(Object.isFrozen(hostRecord._launchEnvOverrides), true);

  const legacyLead = adopt({ launchEnvironment: undefined, modelStorageRoots: ROOTS,
    recipe: recipe('private-owner-required'), agentRole: undefined, agentType: 'claude' });
  assert.deepEqual(legacyLead._launchEnvOverrides, { ...ROOTS });
  assert.equal(legacyLead._launchEnvOverridesCaptureState, 'captured-empty');
  assert.equal(legacyLead._launchEnvUnavailableReason, null);

  const legacyWorker = adopt({ launchEnvironment: undefined, modelStorageRoots: ROOTS,
    recipe: recipe('private-owner-required'), agentRole: 'worker', agentType: 'claude' });
  assert.deepEqual(legacyWorker._launchEnvOverrides, { ...ROOTS });
  assert.equal(legacyWorker._launchEnvOverridesCaptureState, 'unavailable');
  assert.equal(legacyWorker._launchEnvUnavailableReason, 'legacy_worker_private_env');

  const noStamp = adopt({ launchEnvironment: null, modelStorageRoots: {}, recipe: null, ...LEAD });
  assert.deepEqual(noStamp._launchEnvOverrides, {});
  assert.equal(noStamp._launchEnvOverridesCaptureState, 'unavailable');
  assert.equal(noStamp._launchEnvUnavailableReason, 'legacy_no_receipt');
  for (const session of [hostRecord, legacyLead, legacyWorker, noStamp]) {
    assert.notEqual(session._launchEnvOverridesCaptureState, 'unknown');
  }
});

test('the adoption block no longer freezes the legacy unknown stamp', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.equal(source.includes("'captured-empty' : 'unknown'"), false,
    'the receipt-driven unknown stamp must be gone');
  const at = source.indexOf("require('./lib/adopted-launch-environment')");
  assert.notEqual(at, -1, 'the adoption block derives the launch environment');
  const block = source.slice(at - 400, at + 1200);
  assert.equal(block.includes('_stampWorkerMarkers(session)'), true, 'derived AFTER the worker stamp');
  assert.equal(block.includes('session._launchEnvOverrides = adoptedLaunchEnv.overrides'), true);
  assert.equal(block.includes('session._launchEnvOverridesCaptureState = adoptedLaunchEnv.state'), true);
  assert.equal(block.includes('session._launchEnvUnavailableReason = adoptedLaunchEnv.reason'), true);
  assert.equal(block.includes("recordSessionDiagnostic(id, 'launch-env-adopted'"), true);
  assert.equal(block.includes('rule: LAUNCH_ENV_RULE'), true);
  // The NAME being present is not enough: the block imports LAUNCH_ENV_RULE from the adoption module, so
  // the module must actually export it or the diagnostic stamps `rule: undefined` at runtime.
  assert.equal(require('../lib/adopted-launch-environment').LAUNCH_ENV_RULE, LAUNCH_ENV_RULE,
    'the adoption module re-exports the rule the diagnostic stamps');
  assert.equal(block.includes("CaptureState = 'unknown'"), false, 'no row of the derivation assigns unknown');
});

test('the projector refuses an unavailable launch environment and admits a reinterpreted one', async () => {
  // The runtime's getSessionInfo is not exported, so the projector is driven through the ONE service
  // method that reads launchEnvironment: the switch request's gate (lib/lead-model-switch.js:470).
  const { createLeadModelSwitchRuntime } = require('../lib/lead-model-switch-runtime');
  const { extractResumeTarget } = require('../lib/session-history');
  const runtimeFor = (session) => createLeadModelSwitchRuntime({
    getSession: (id) => (id === session.id ? session : undefined),
    detectAgentType: () => 'claude',
    lifecycleResumeTarget: (source) => source._claudeSessionId || '',
    extractResumeTarget,
    statusBus: new EventEmitter(),
  });
  const body = { model_id: 'claude-sonnet-4-5', scope: 'session', client_request_id: 'request-1',
    expected_intent_revision: 0,
    expected_owner: { ctmSessionId: 's1', agentType: 'claude', providerSessionId: 'thread-1', processGeneration: 0 } };
  const base = { id: 's1', type: 'pty', cmd: 'claude', ptyProcess: { pid: 1 }, _claudeSessionId: 'thread-1',
    model_id: 'claude-sonnet-4-5', _modelProcessGeneration: 0 };

  const unavailable = await runtimeFor({ ...base, _launchEnvOverrides: {},
    _launchEnvOverridesCaptureState: 'unavailable', _launchEnvUnavailableReason: 'legacy_worker_private_env' })
    .request('s1', body);
  assert.deepEqual({ ok: unavailable.ok, status: unavailable.status, code: unavailable.code,
    reason: unavailable.reason }, { ok: false, status: 409, code: 'lead_switch_unsupported',
    reason: 'source_launch_environment_unavailable' }, 'unavailable projects as state unavailable');
  // The captured / reinterpreted states are past the launch-environment gate: this one request fails
  // later, on the private owner resolver (the runtime is built without one), not on the environment.
  const reinterpreted = await runtimeFor({ ...base, _launchEnvOverrides: { HOME: '/h' },
    _launchEnvOverridesCaptureState: 'captured-empty' }).request('s1', body);
  assert.notEqual(reinterpreted.reason, 'source_launch_environment_unavailable',
    'a reinterpreted captured-empty lead is past the launch-environment gate');
  const captured = await runtimeFor({ ...base, _launchEnvOverrides: { FOO: 'x' },
    _launchEnvOverridesCaptureState: 'captured' }).request('s1', body);
  assert.notEqual(captured.reason, 'source_launch_environment_unavailable', 'a captured environment passes');
  // 'unknown' and 'unavailable' both refuse here -- and this is the ONLY observable difference today:
  // the refusal's `cause` is what will name which of the two it was.
  const attached = await runtimeFor({ ...base }).request('s1', body);
  assert.equal(attached.reason, 'source_launch_environment_unavailable',
    'a session CTM never wrote a field for keeps the legacy unknown reading');

  // The reason field itself: pinned structurally, because the gate's `cause` publish is out of scope here.
  const runtimeSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'lead-model-switch-runtime.js'), 'utf8');
  assert.equal(runtimeSource.includes("Object.freeze({ state: 'unavailable', values: null, reason: session._launchEnvUnavailableReason || null })"), true);
  assert.equal(runtimeSource.includes("Object.freeze({ state: 'unknown', values: null, reason: 'no_capture' })"), true);
  assert.equal(runtimeSource.includes("Object.freeze({ state: 'captured', values: Object.freeze({}), reason: null })"), true);
});

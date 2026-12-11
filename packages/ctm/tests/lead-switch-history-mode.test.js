'use strict';

// The history-mode primitive and the two gates that read it. The end-to-end proof that a
// never-prompted Claude source now reaches `awaiting_turn` lives beside the other routed restore
// cases in tests/claude-model-truth.test.js; this file owns the unit matrix, the store
// validator, the pre-park planner refusal and the abuse cases.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  HISTORY_MODES, MODEL_ORIGINS, resolveSourceHistoryMode, recipeHistoryMode, sourceModelOrigin, targetThreadClause,
} = require('../lib/lead-switch-history-mode');
const { freshEvidenceInputs, planFreshRelaunch } = require('../lib/park-fresh-relaunch');
const { validateRecipe } = require('../lib/lead-model-transition-store');
const { authorizeLiveTargetRestore, forwardControllerRestoreClaim,
  capturePrivateSourceEnvironment, attachPrivateSourceRecoveryEnvironment,
  getPrivateSourceRecoveryEnvironment, projectDeferredRestoreLaunch,
} = require('../lib/lead-model-restore-reconciliation');
const { createLeadTransitionTargetPlanner, createSourceHistoryModeResolver } = require('../lib/lead-model-switch-runtime');
const { createLeadModelSwitch } = require('../lib/lead-model-switch');
const { createCodingSessionGenerationRuntime } = require('../lib/coding-session-generation-runtime');
const { createCodingSessionModelRuntime } = require('../lib/coding-session-model-runtime');
const { createLaunchPlanCoordinator } = require('../lib/launch-plan-pool');
const { extractResumeTarget } = require('../lib/session-history');
const sessionCreateProvider = require('../lib/session-create/provider-process');
const { resolveCreateLaunchParams } = require('../lib/create/resolve-launch-params');
const { resolveResumeRungOffThread } = require('../lib/resume-from-store-client');

// ---------------------------------------------------------------------------------------------
// The oracle matrix. 'none' is returned ONLY for a DEFINITE absence: the ladder said
// 'fresh'. Everything else -- a found/unknown rung, a throw, a rejection, an unknown agent, a
// Claude session with no jsonlPath to look up, or a transcript already on disk -- is 'present'.
// ---------------------------------------------------------------------------------------------
test('resolveSourceHistoryMode answers none only for a definite absence and never throws', async () => {
  assert.deepEqual([...HISTORY_MODES], ['none', 'present'], 'the mode vocabulary is exactly two words');
  const rung = (value) => async () => value;
  const mustNotBeConsulted = async () => { throw new Error('the ladder must not be consulted for this input'); };
  const cases = [
    ['claude with a jsonlPath and rung fresh', { agentType: 'claude', ctmSessionId: 's1', jsonlPath: '/tmp/t/a.jsonl', resumeId: 'a', resolveRung: rung({ rung: 'fresh' }) }, 'none'],
    ['codex with a rollout path and rung fresh', { agentType: 'codex', ctmSessionId: 's1', jsonlPath: '/tmp/rollout.jsonl', resolveRung: rung({ rung: 'fresh' }) }, 'none'],
    ['claude whose ladder found something', { agentType: 'claude', ctmSessionId: 's1', jsonlPath: '/tmp/t/a.jsonl', resumeId: 'a', resolveRung: rung({ rung: 'store' }) }, 'present'],
    ['codex whose ladder found nothing but is NOT fresh', { agentType: 'codex', ctmSessionId: 's1', jsonlPath: '/tmp/rollout.jsonl', resolveRung: rung({ rung: 'transcript' }) }, 'present'],
    ['a ladder that answers nothing at all', { agentType: 'claude', ctmSessionId: 's1', jsonlPath: '/tmp/t/a.jsonl', resumeId: 'a', resolveRung: rung(undefined) }, 'present'],
    ['an unknown agent', { agentType: 'gemini', ctmSessionId: 's1', jsonlPath: '/tmp/t/a.jsonl', resolveRung: rung({ rung: 'fresh' }) }, 'present'],
    ['claude with an EMPTY jsonlPath (nothing to look up)', { agentType: 'claude', ctmSessionId: 's1', jsonlPath: '', resumeId: 'a', resolveRung: mustNotBeConsulted }, 'present'],
    ['a transcript already on disk', { agentType: 'claude', ctmSessionId: 's1', jsonlPath: '/tmp/t/a.jsonl', resumeId: 'a', resumeEvidence: true, resolveRung: mustNotBeConsulted }, 'present'],
    ['a ladder that THREW', { agentType: 'claude', ctmSessionId: 's1', jsonlPath: '/tmp/t/a.jsonl', resumeId: 'a', resolveRung: async () => { throw new Error('unreadable store'); } }, 'present'],
    ['a ladder that REJECTED', { agentType: 'claude', ctmSessionId: 's1', jsonlPath: '/tmp/t/a.jsonl', resumeId: 'a', resolveRung: () => Promise.reject(new Error('pool inactive')) }, 'present'],
    ['opencode with no captured resume id', { agentType: 'opencode', ctmSessionId: 's1', jsonlPath: '', resolveRung: mustNotBeConsulted }, 'none'],
    ['opencode with a captured resume id', { agentType: 'opencode', ctmSessionId: 's1', jsonlPath: '', resumeId: 'ses_1', resolveRung: mustNotBeConsulted }, 'present'],
    ['a missing input object', {}, 'present'],
  ];
  for (const [label, input, expected] of cases) {
    assert.equal(await resolveSourceHistoryMode(input), expected, label);
  }
});

// ---------------------------------------------------------------------------------------------
// ONE jsonlPath derivation. The helper is the only definition, `planFreshRelaunch`
// uses it, and the history-mode resolver never grows a copy.
// ---------------------------------------------------------------------------------------------
test('the jsonlPath/resume-evidence derivation has exactly one definition', async () => {
  const cases = [
    ['claude, transcript present', { agentType: 'claude', transcript: { missing: false, filePath: '/tmp/t/a.jsonl' } }, { resumeEvidence: true, jsonlPath: '/tmp/t/a.jsonl' }],
    ['claude, transcript missing but a candidate path exists', { agentType: 'claude', transcript: { missing: true, candidates: ['/tmp/t/candidate.jsonl'] } }, { resumeEvidence: false, jsonlPath: '/tmp/t/candidate.jsonl' }],
    ['claude, no transcript at all', { agentType: 'claude', transcript: null }, { resumeEvidence: false, jsonlPath: '' }],
    ['codex, rollout on disk', { agentType: 'codex', codexRolloutPath: '/tmp/rollout.jsonl' }, { resumeEvidence: true, jsonlPath: '/tmp/rollout.jsonl' }],
    ['codex, no rollout', { agentType: 'codex' }, { resumeEvidence: false, jsonlPath: '' }],
    ['opencode never has file evidence', { agentType: 'opencode', transcript: { missing: false, filePath: '/tmp/t/a.jsonl' } }, { resumeEvidence: false, jsonlPath: '/tmp/t/a.jsonl' }],
  ];
  for (const [label, input, expected] of cases) {
    assert.deepEqual(freshEvidenceInputs(input), expected, label);
  }
  // The rule is one definition: `planFreshRelaunch` reads the helper's answer, and the history-mode
  // module consumes the same helper rather than re-deriving the path.
  const relaunchSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'park-fresh-relaunch.js'), 'utf8');
  assert.equal((relaunchSource.match(/transcript\.missing === false/g) || []).length, 1,
    'the file-on-disk rule is written once');
  assert.match(relaunchSource, /const \{ resumeEvidence, jsonlPath \} = freshEvidenceInputs\(/,
    'planFreshRelaunch consumes the shared helper');
  const modeSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'lead-switch-history-mode.js'), 'utf8');
  assert.equal(modeSource.includes('missing === false'), false, 'the history-mode module re-derives nothing');
  assert.match(modeSource, /require\('\.\/park-fresh-relaunch'\)/);
  // Behavioural proof that the extraction did not move the decision: a transcript on disk stops park
  // before the ladder, and a ladder that answers 'fresh' produces the fresh relaunch args.
  const storedTask = { cmd: 'claude', args: ['--session-id', 'ctm-1'] };
  const ladder = async () => ({ rung: 'fresh' });
  const freshSpec = await planFreshRelaunch({ session: { id: 'ctm-1', cmd: 'claude' }, agentType: 'claude',
    resumeId: 'ctm-1', transcript: { missing: true, candidates: ['/tmp/t/ctm-1.jsonl'] },
    codexRolloutPath: '', storedTask, resolveRung: ladder });
  assert.deepEqual(freshSpec, { cmd: 'claude', args: ['--session-id', 'ctm-1'] });
  const onDisk = await planFreshRelaunch({ session: { id: 'ctm-1', cmd: 'claude' }, agentType: 'claude',
    resumeId: 'ctm-1', transcript: { missing: false, filePath: '/tmp/t/a.jsonl' }, codexRolloutPath: '',
    storedTask, resolveRung: async () => { throw new Error('a transcript on disk must stop park first'); } });
  assert.equal(onDisk, null);
});

// ---------------------------------------------------------------------------------------------
// The store validator. An ABSENT key stays valid and reads 'present'; a third spelling is a
// TypeError naming the recipe label.
// ---------------------------------------------------------------------------------------------
test('the recipe validator accepts an absent mode, refuses a third spelling', () => {
  const recipe = (extra = {}) => ({ id: 't1:target', sessionId: 's1', providerThreadId: 'thread-1',
    harness: 'claude-code', processGeneration: 2, ...extra });
  const withoutKey = validateRecipe(recipe(), 's1', 2, 'targetRecipe');
  assert.equal(Object.hasOwn(withoutKey, 'historyMode'), false, 'a recipe without the key stays valid');
  assert.equal(recipeHistoryMode(withoutKey), 'present', 'and it reads as present');
  assert.equal(recipeHistoryMode(null), 'present');
  assert.equal(recipeHistoryMode({ historyMode: 'none' }), 'none');
  assert.equal(recipeHistoryMode({ historyMode: 'MAYBE' }), 'present');
  assert.equal(validateRecipe(recipe({ historyMode: 'none' }), 's1', 2, 'targetRecipe').historyMode, 'none');
  assert.equal(validateRecipe(recipe({ historyMode: 'present' }), 's1', 2, 'targetRecipe').historyMode, 'present');
  assert.throws(() => validateRecipe(recipe({ historyMode: 'maybe' }), 's1', 2, 'targetRecipe'),
    (error) => error instanceof TypeError && error.message === 'targetRecipe.historyMode is invalid');
  assert.throws(() => validateRecipe(recipe({ historyMode: true }), 's1', 2, 'sourceRecipe'),
    (error) => error instanceof TypeError && error.message === 'sourceRecipe.historyMode has an invalid value');
});

// ---------------------------------------------------------------------------------------------
// The restore receipt. A 'none' transition authorizes a resume-less plan; the same plan
// under 'present' (or with no key at all) is refused, as is a 'none' plan that DOES resume.
// ---------------------------------------------------------------------------------------------
function restoreFixture({ sourceMode, targetMode, planArgs = ['--session-id', 's1'], planResume = null,
  ctmSessionId = 's1', targetThread = 's1', routeId = null } = {}) {
  const transition = {
    transition_id: 't1', ctm_session_id: ctmSessionId, revision: 3, state: 'handing_off',
    source_generation: 1, target_generation: 2,
    request: { modelId: routeId ? 'routed-model' : 'source-model', effortOnly: false },
    source_recipe: { sessionId: ctmSessionId, providerThreadId: targetThread, harness: 'claude-code',
      wireModelId: 'source-model', processGeneration: 1, ...(sourceMode ? { historyMode: sourceMode } : {}) },
    target_recipe: { sessionId: ctmSessionId, providerThreadId: targetThread, harness: 'claude-code',
      wireModelId: routeId ? 'routed-model' : 'source-model', processGeneration: 2,
      ...(targetMode ? { historyMode: targetMode } : {}) },
  };
  const launchPlan = { sessionId: ctmSessionId, generation: 2, agentType: 'claude', args: planArgs, resume: planResume };
  // The ONE sanctioned way to carry the private receipt: the controller's own normalizer, exactly as
  // the server forwarding path calls it (the symbol is module-private on purpose).
  const controllerOptions = { preparedLaunchPlan: launchPlan, launchModelOverride: routeId ? 'routed-model' : 'source-model',
    leadModelTransition: { transitionId: 't1', revision: 3, sourceGeneration: 1, targetGeneration: 2 },
    source: 'lead-model' };
  const options = forwardControllerRestoreClaim(controllerOptions, controllerOptions);
  assert.equal(options.leadModelTransition.transitionId, 't1', 'the claim is carried non-enumerably');
  return { transition, options, launchPlan };
}

test('a none transition authorizes its resume-less target plan, and present/absent refuses it', () => {
  const authorize = (fixture) => authorizeLiveTargetRestore({ ...fixture, stagedToken: null });
  assert.deepEqual(authorize(restoreFixture({ sourceMode: 'none', targetMode: 'none' })),
    { authorized: true, ownerKind: 'native-target' },
    'the never-prompted source authorizes a plan with no resume selector and no resume metadata');
  assert.deepEqual(authorize(restoreFixture({ sourceMode: 'present', targetMode: 'present' })),
    { authorized: false, reason: 'host_target_receipt_mismatch' });
  assert.deepEqual(authorize(restoreFixture({})), { authorized: false, reason: 'host_target_receipt_mismatch' },
    'a recipe pair written before this change carries no key and keeps the exact old behaviour');
  assert.deepEqual(authorize(restoreFixture({ sourceMode: 'none', targetMode: 'present' })),
    { authorized: false, reason: 'host_target_receipt_mismatch' },
    'the target mode alone decides a present read');
  assert.deepEqual(authorize(restoreFixture({ sourceMode: 'none', targetMode: 'none', targetThread: 'other-thread' })),
    { authorized: false, reason: 'host_target_receipt_mismatch' },
    'a none plan for a recipe that does not name the CTM session is refused');
  assert.deepEqual(authorize(restoreFixture({ sourceMode: 'none', targetMode: 'none', planResume: { sessionId: 's1' } })),
    { authorized: false, reason: 'host_target_receipt_mismatch' },
    'a none transition whose plan carries resume metadata is refused');
});

test('a none Claude plan must name the recipe thread in its own --session-id', () => {
  const recipe = { historyMode: 'none', providerThreadId: 'thread-a' };
  const plan = (args) => ({ agentType: 'claude', resume: null, args });
  assert.equal(targetThreadClause({ source: recipe, target: recipe, launchPlan: plan(['--session-id', 'thread-a']) }), true);
  assert.equal(targetThreadClause({ source: recipe, target: recipe, launchPlan: plan(['--session-id=thread-a']) }), true);
  assert.equal(targetThreadClause({ source: recipe, target: recipe, launchPlan: plan(['--session-id', 'thread-b']) }), false);
  assert.equal(targetThreadClause({ source: recipe, target: recipe, launchPlan: plan([]) }), false);
  assert.equal(targetThreadClause({ source: recipe, target: { ...recipe, providerThreadId: '' }, launchPlan: plan(['--session-id', '']) }), false);
});

test('a none transition whose plan argv resumes a thread is refused', () => {
  const fixture = restoreFixture({ sourceMode: 'none', targetMode: 'none', planArgs: ['--resume', 'thread-x'] });
  const result = authorizeLiveTargetRestore({ ...fixture, stagedToken: null });
  assert.deepEqual(result, { authorized: false, reason: 'host_target_receipt_mismatch' });
  // The argv form is what matters: `--session-id <ctm>` is NOT a resume selector, `--resume X` is.
  assert.equal(extractResumeTarget('claude', ['--session-id', 's1']), null);
  assert.equal(extractResumeTarget('claude', ['--resume', 'thread-x'])?.sessionId, 'thread-x');
  assert.deepEqual(restoreFixture({ sourceMode: 'none', targetMode: 'none' }).launchPlan.args, ['--session-id', 's1']);
});

test('the clause is the shared definition, for both the receipt and the pre-park planner', () => {
  const receiptSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'lead-model-restore-reconciliation.js'), 'utf8');
  assert.equal(receiptSource.includes('planThread === targetThread'), false,
    'the inlined comparison is gone; the clause owns it now');
  assert.equal(receiptSource.includes('planThread'), false, 'the unused local is gone too');
  assert.match(receiptSource, /targetThreadClause\(\{ source, target, launchPlan \}\)/);
  const runtimeSource = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'lead-model-switch-runtime.js')));
  const plannerStart = runtimeSource.indexOf('function createLeadTransitionTargetPlanner');
  const resolverStart = runtimeSource.indexOf('function createSourceHistoryModeResolver');
  assert.ok(plannerStart > 0 && resolverStart > plannerStart, 'both functions exist');
  const plannerSource = runtimeSource.slice(plannerStart, resolverStart);
  assert.match(plannerSource, /if \(!targetThreadClause\(\{ source: \{ historyMode \}, target: \{ historyMode, providerThreadId: canonicalThreadId \},/,
    'the pre-park planner runs the SAME clause');
  assert.equal(plannerSource.includes('planThread === targetThread'), false, 'no second copy of the comparison');
});

// ---------------------------------------------------------------------------------------------
// (behaviour): the REAL planner refuses before park. The controller is driven with the real
// planner as its plan-preparation seam, so "no park call happened" is asserted through the park spy.
// ---------------------------------------------------------------------------------------------
function plannerHarness({ session, planFor }) {
  const sessions = new Map([[session.id, session]]);
  const ownerOp = (() => {
    let counter = 140;
    return async (operation, payload) => {
      counter = Math.max(counter, Number(payload.minimumGeneration) || 0) + 1;
      return { generation: counter };
    };
  })();
  const getSession = (id) => sessions.get(id);
  const detectAgentType = (cmd) => (String(cmd).includes('codex') ? 'codex' : 'claude');
  const runtime = createCodingSessionGenerationRuntime({
    requestOwner: ownerOp, getSession, sessionCreateProvider, reportDiagnostic: () => {},
    reserve: (sessionId, minimumGeneration) => coordinator.reserveGeneration(sessionId, minimumGeneration),
  });
  const coordinator = createLaunchPlanCoordinator({
    prepare: async (spec) => planFor(spec),
    allocateGeneration: (request) => runtime.allocateGeneration(request),
  });
  const planner = createLeadTransitionTargetPlanner({
    getSession, detectAgentType, extractResumeTarget,
    codingSessionGenerationRuntime: runtime,
    runReadPoolOp: async () => ({ resolved: null }),
    dbModule: { getDbPath: () => '/tmp/lead-switch-history-mode.db' },
    cacheSessionOwnershipProjection: () => {},
    sessionMcpProfileSetting: () => '',
    launchPlanWarmInputs: async () => ({}),
    coordinator,
    noteLaunchPlanReadinessGeneration: () => {},
    serverConfig: { HOME: '/tmp', CTM_CODEX_MCP_TRANSPORT_GUARD: '0' },
    codexPaths: { codexHome: () => '/tmp/.codex' },
    agentCliCacheFile: '/tmp/lead-switch-history-mode-cache.json',
    memdaPort: 3457, sessionTranscriptTrashRoot: '/tmp/lead-switch-history-mode-trash',
    modelStateRuntime: createCodingSessionModelRuntime({ getSession, requestOwner: ownerOp }),
  });
  return { planner, sessions };
}

function sourceSession(overrides = {}) {
  return { id: 's1', cmd: 'claude', args: ['--resume', 's1'], cwd: '/tmp',
    _claudeSessionId: 's1', _modelProcessGeneration: 1, _launchPlanGeneration: 1, ...overrides };
}

function controllerHarness({ session, planner = null, resolveSourceHistoryMode = null }) {
  const calls = { park: [], restore: [], transitionBegins: 0, diagnostics: [] };
  const sourceSessionFor = session;
  const owner = { ctmSessionId: sourceSessionFor.id, agentType: 'claude',
    providerSessionId: sourceSessionFor._claudeSessionId, processGeneration: 1 };
  const emitted = [];
  const svc = createLeadModelSwitch({
    getSessionInfo: () => ({ type: 'pty', agent: 'claude', modelId: 'claude-opus-5-5',
      resumeId: sourceSessionFor._claudeSessionId, live: true, launchEnvironment: { state: 'captured', values: {} } }),
    isIdle: async () => true,
    captureActionContext: () => ({ owner, isCurrent: () => true }),
    readModelIntent: async () => ({ revision: 0, intent: null }),
    park: async (id) => { calls.park.push(id); return { ok: true }; },
    restore: async (id) => { calls.restore.push(id); return true; },
    writeCodexDefault: async () => ({ state: 'written' }),
    writeCodexDefaultEffort: async () => ({ state: 'written' }),
    effortsFor: async () => ({ values: ['low', 'medium', 'high'], model_default: 'medium' }),
    getStoredEffort: () => null,
    persistEffort: () => {},
    ...(typeof planner === 'function' ? { prepareTargetPlan: planner } : {}),
    ...(typeof resolveSourceHistoryMode === 'function' ? { resolveSourceHistoryMode } : {}),
    resolveLeadRoute: async () => ({ ok: false, reason: 'proxy_unconfigured' }),
    prepareHistory: async () => ({ ok: true }),
    beginTransition: async ({ transitionId, sessionId, source, target }) => {
      calls.transitionBegins += 1;
      calls.lastRecipes = { source, target };
      const sourceRecipe = { id: `${transitionId}:source`, sessionId, providerThreadId: source.providerThreadId,
        harness: 'claude-code', processGeneration: source.processGeneration, historyMode: source.historyMode };
      const targetRecipe = { id: `${transitionId}:target`, sessionId, providerThreadId: source.providerThreadId,
        harness: 'claude-code', processGeneration: source.processGeneration + 1, historyMode: source.historyMode };
      return { ok: true, transition: { transitionId, revision: 0, state: 'queued',
        sourceGeneration: source.processGeneration, targetGeneration: source.processGeneration + 1,
        sourceRecipeId: sourceRecipe.id, sourceRecipe, targetRecipeId: targetRecipe.id, targetRecipe } };
    },
    advanceTransition: async (input) => ({ changed: true, transition: { revision: input.expectedRevision + 1 } }),
    commitTransition: async () => ({ committed: true }),
    recoverSource: async () => ({ ok: true }),
    getLeadRoute: () => null,
    persistLeadRoute: () => {},
    broadcast: (message) => emitted.push(message),
    diagnostic: (id, kind, detail) => calls.diagnostics.push([id, kind, detail]),
  });
  return { svc, calls, emitted, owner,
    body: (extra = {}) => ({ client_request_id: 'c1', expected_owner: owner, expected_intent_revision: 0, ...extra }) };
}

test('the controller refuses in preparing and never parks when the plan cannot be receipted', async () => {
  for (const [label, historyMode, plan] of [
    ['present with a both-absent plan', 'present', { agentType: 'claude', args: ['--session-id', 's1'], resume: null }],
    ['none with a plan that resumes', 'none', { agentType: 'claude', args: ['--resume', 's1'], resume: { sessionId: 's1' } }],
  ]) {
    const session = sourceSession();
    const { planner } = plannerHarness({ session, planFor: () => ({ ...plan, cwd: '/tmp', projectEnv: {}, blockReason: null }) });
    const h = controllerHarness({ session, planner, resolveSourceHistoryMode: async () => historyMode });
    const result = await h.svc.request('s1', h.body({ model_id: 'claude-sonnet-5-2', scope: 'session' }));
    assert.equal(result.ok, false, label);
    assert.equal(result.code, 'lead_target_resume_inconsistent', label);
    assert.equal(h.calls.park.length, 0, `${label}: the source is never parked`);
    assert.equal(h.calls.transitionBegins, 0, `${label}: no recipe is written`);
  }
});

// ---------------------------------------------------------------------------------------------
// Abuse: a superseding request that arrives while the history mode is being resolved wins; the
// superseded request writes nothing. A resolver that hangs is bounded by the client's own timeout, so
// the worst outcome is 'present' -- never a lost conversation and never an unbounded await.
// ---------------------------------------------------------------------------------------------
test('a superseding request during the history-mode await refuses with no recipe written', async () => {
  // Deterministic hand-off, never a sleep: the resolver signals the instant each request reaches the
  // mode await, so the ordering below is not a timing guess.
  const gates = [];
  const reachedFirst = Promise.withResolvers();
  const reachedSecond = Promise.withResolvers();
  let call = 0;
  const h = controllerHarness({ session: sourceSession(),
    resolveSourceHistoryMode: () => {
      call += 1;
      (call === 1 ? reachedFirst : reachedSecond).resolve();
      return new Promise((resolve) => { gates.push(resolve); });
    } });
  const first = h.svc.request('s1', h.body({ model_id: 'claude-sonnet-5-2', scope: 'session' }));
  await reachedFirst.promise;
  assert.equal(h.calls.transitionBegins, 0, 'nothing is claimed before the mode is known');
  const second = h.svc.request('s1', h.body({ client_request_id: 'c2', model_id: 'claude-sonnet-5-2', scope: 'session' }));
  await reachedSecond.promise;
  assert.equal(gates.length, 2, 'each request resolves its own mode');
  gates[0]('none');
  const result = await first;
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.code, 'lead_switch_superseded', JSON.stringify(result));
  assert.equal(h.calls.transitionBegins, 0, 'the superseded request wrote no recipe');
  gates[1]('present');
  await second;
});

test('the ladder is bounded by the client contract, so a stalled read can only yield present', async () => {
  // lib/resume-from-store-client.js bounds every rung read (2 s default) and answers a non-committal
  // rung or rejects; the resolver is written against that contract and adds no timer of its own, so a
  // stalled store can never hang the switch and can never be read as an absence. This drives the REAL
  // client binding: with no read pool active it rejects, and the mode must still be 'present'.
  const resolveRung = (query) => resolveResumeRungOffThread({ ...query, dbPath: '/tmp/lead-switch-history-mode.db' });
  assert.equal(await resolveSourceHistoryMode({ agentType: 'claude', ctmSessionId: 's1',
    jsonlPath: '/tmp/t/a.jsonl', resumeId: 'a', resolveRung }), 'present');
});

// ---------------------------------------------------------------------------------------------
// The runtime wiring: the host resolver is composed from the SAME park inputs, and an injected
// resolver wins. A host with neither keeps the controller's 'present' default.
// ---------------------------------------------------------------------------------------------
test('the composed host resolver reads the park inputs and answers present for an unknown session', async () => {
  const sessions = new Map([['s1', { id: 's1', cmd: 'claude', _claudeSessionId: 's1' }]]);
  const prepared = [];
  const resolve = createSourceHistoryModeResolver({
    getSession: (id) => sessions.get(id),
    detectAgentType: () => 'claude',
    lifecycleResumeTarget: (session) => session._claudeSessionId || '',
    prepareLifecycleTranscript: async (session) => {
      prepared.push(session.id);
      return { transcript: { missing: true, candidates: ['/tmp/t/s1.jsonl'] }, codexRolloutPath: '' };
    },
    resolveRung: async (query) => { assert.equal(query.jsonlPath, '/tmp/t/s1.jsonl'); return { rung: 'fresh' }; },
  });
  assert.equal(await resolve('s1'), 'none');
  assert.deepEqual(prepared, ['s1'], 'the resolver prepares the transcript exactly as park does');
  assert.equal(await resolve('missing'), 'present');
  assert.deepEqual(prepared, ['s1'], 'an unknown session consults nothing');
  // A host that supplies neither input can never claim an absence.
  const bare = createSourceHistoryModeResolver({ getSession: (id) => sessions.get(id), detectAgentType: () => 'claude',
    lifecycleResumeTarget: () => 's1' });
  assert.equal(await bare('s1'), 'present');
  // The runtime prefers an INJECTED resolver (the tests' seam) over composing one from host inputs.
  const runtimeSource = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'lead-model-switch-runtime.js')));
  assert.match(runtimeSource, /\? host\.resolveSourceHistoryMode/, 'an injected host resolver wins');
  assert.match(runtimeSource, /resolveSourceHistoryMode: resolveSourceHistoryModeForSession,/, 'and it is the one the service is handed');
});

// ---------------------------------------------------------------------------------------------
// The model-ORIGIN primitive. 'cli-default' is claimed ONLY for a source
// that never named a model anywhere — a 'none' history mode AND the runtime's own `cliDefaultModel`
// proof. Everything else — a 'present' mode, a false or MISSING proof, a recipe written before this
// change — is 'observed', which is today's behaviour: the rollback passes the recorded model.
// ---------------------------------------------------------------------------------------------
test('sourceModelOrigin claims cli-default only for an unprompted, model-less source', () => {
  assert.deepEqual([...MODEL_ORIGINS], ['observed', 'cli-default'], 'the origin vocabulary is exactly two words');
  const cases = [
    ['a never-prompted source that names no model', { historyMode: 'none', cliDefaultModel: true }, 'cli-default'],
    ['a never-prompted source whose model is only UNKNOWN', { historyMode: 'none', cliDefaultModel: false }, 'observed'],
    ['a never-prompted source with no proof field at all', { historyMode: 'none' }, 'observed'],
    ['a prompted source on the same facts', { historyMode: 'present', cliDefaultModel: true }, 'observed'],
    ['a recipe written before this change', { cliDefaultModel: true }, 'observed'],
    ['a truthy non-boolean proof is not a proof', { historyMode: 'none', cliDefaultModel: 'yes' }, 'observed'],
    ['a missing source', undefined, 'observed'],
  ];
  for (const [label, source, expected] of cases) assert.equal(sourceModelOrigin(source), expected, label);
});

// ---------------------------------------------------------------------------------------------
// The journaled source recipe carries the origin in exactly two spellings. ABSENT stays valid
// (a recipe written before this change reads as 'observed'); a third spelling is refused by the SAME
// validator that owns every other recipe field.
// ---------------------------------------------------------------------------------------------
test('the recipe validator carries modelOrigin and refuses a third spelling', () => {
  const recipe = (extra = {}) => ({ id: 't1:source', sessionId: 's1', providerThreadId: 'thread-1',
    harness: 'claude-code', processGeneration: 1, ...extra });
  const withoutKey = validateRecipe(recipe(), 's1', 1, 'sourceRecipe');
  assert.equal(Object.hasOwn(withoutKey, 'modelOrigin'), false, 'a recipe written before this change stays loadable');
  assert.equal(sourceModelOrigin(withoutKey), 'observed', 'and it reads as observed');
  assert.equal(validateRecipe(recipe({ modelOrigin: 'cli-default' }), 's1', 1, 'sourceRecipe').modelOrigin, 'cli-default');
  assert.equal(validateRecipe(recipe({ modelOrigin: 'observed' }), 's1', 1, 'sourceRecipe').modelOrigin, 'observed');
  assert.equal(validateRecipe(recipe({ modelOrigin: null }), 's1', 1, 'sourceRecipe').modelOrigin, null,
    'an explicit null is "no proof recorded", exactly like an absent key');
  assert.throws(() => validateRecipe(recipe({ modelOrigin: 'cli_default' }), 's1', 1, 'sourceRecipe'),
    (error) => error instanceof TypeError && error.message === 'sourceRecipe.modelOrigin is invalid',
    'the wire spelling of the CLI default is never a recipe value');
  assert.throws(() => validateRecipe(recipe({ modelOrigin: true }), 's1', 1, 'sourceRecipe'),
    (error) => error instanceof TypeError && error.message === 'sourceRecipe.modelOrigin has an invalid value');
});

// ---------------------------------------------------------------------------------------------
// The private source-recovery record. An EMPTY model is legitimate
// ONLY for a source whose own record says 'cli-default' — that rollback deliberately passes no
// `launchModelOverride`. Every other empty model is refused where the record is made, and the
// deferred-restore projection keeps the same rule.
// ---------------------------------------------------------------------------------------------
test('an empty source model is recorded only with the explicit cli-default origin', () => {
  const environment = capturePrivateSourceEnvironment({ CLAUDE_CONFIG_DIR: '/tmp/source-home' });
  assert.equal(environment.state, 'captured');
  const attach = (modelId, extra = {}) => {
    const options = { expectedProviderThreadId: 'thread-x', launchArgsOverride: ['--session-id', 'thread-x'],
      launchCmdOverride: '/opt/claude', launchCwdOverride: '/work' };
    const attached = attachPrivateSourceRecoveryEnvironment(options, { ctmSessionId: 'tab-1', agent: 'claude',
      modelId, providerThreadId: 'thread-x', environment, ...extra });
    return { options, attached };
  };
  const cases = [
    ['a cli-default source with no model at all', '', { modelOrigin: 'cli-default' }, true],
    ['a cli-default source that says so explicitly', '', { modelOrigin: 'cli-default' }, true],
    ['an empty model with NO origin', '', {}, false],
    ['an empty model claimed as observed', '', { modelOrigin: 'observed' }, false],
    ['a known model with a cli-default origin', 'claude-opus-5-5', { modelOrigin: 'cli-default' }, true],
    ['a known model with no origin', 'claude-opus-5-5', {}, true],
  ];
  for (const [label, modelId, extra, expected] of cases) {
    assert.equal(attach(modelId, extra).attached, expected, label);
  }
  // The record itself is bounded and explicit: it carries the origin it was given, never a guess.
  const { options, attached } = attach('', { modelOrigin: 'cli-default' });
  assert.equal(attached, true);
  assert.equal(getPrivateSourceRecoveryEnvironment(options).modelOrigin, 'cli-default');
  assert.equal(getPrivateSourceRecoveryEnvironment(options).modelId, '');
  assert.equal(getPrivateSourceRecoveryEnvironment(attach('claude-opus-5-5', { modelOrigin: 'observed' }).options).modelOrigin,
    'observed', 'a known-model record says observed');
});

test('the deferred-restore projection accepts the cli-default empty model and refuses disagreement', () => {
  const environment = capturePrivateSourceEnvironment({});
  const options = { expectedProviderThreadId: 'thread-x', launchArgsOverride: ['--session-id', 'thread-x'],
    launchCmdOverride: '/opt/claude', launchCwdOverride: '/work' };
  assert.equal(attachPrivateSourceRecoveryEnvironment(options, { ctmSessionId: 'tab-1', agent: 'claude',
    modelId: '', providerThreadId: 'thread-x', environment, modelOrigin: 'cli-default' }), true);
  const task = { session_id: 'tab-1', model_id: '', cmd: '/opt/claude', args: ['--session-id', 'thread-x'], cwd: '/work' };
  const projection = projectDeferredRestoreLaunch({ task, sessionLaunchContext: {}, sessionLaunchOverrides: {},
    options });
  assert.equal(projection.sourceRecoveryEnvironmentInvalid, false,
    'the override-less rollback of a cli-default source is a valid deferred restore');
  assert.deepEqual(projection.task.args, ['--session-id', 'thread-x'], 'the captured argv is relaunched verbatim');
  // The record is keyed by the options object itself, so a disagreement has to be staged on that
  // SAME object: the empty model is not a blanket licence for a launch that names another model or
  // another provider thread.
  const overrideOptions = { expectedProviderThreadId: 'thread-x', launchArgsOverride: ['--session-id', 'thread-x'],
    launchModelOverride: 'claude-opus-5-5' };
  assert.equal(attachPrivateSourceRecoveryEnvironment(overrideOptions, { ctmSessionId: 'tab-1', agent: 'claude',
    modelId: '', providerThreadId: 'thread-x', environment, modelOrigin: 'cli-default' }), true);
  assert.equal(projectDeferredRestoreLaunch({ task, sessionLaunchContext: {}, sessionLaunchOverrides: {},
    options: overrideOptions }).sourceRecoveryEnvironmentInvalid, true,
    'an override the record does not carry is refused');
  options.expectedProviderThreadId = 'other-thread';
  assert.equal(projectDeferredRestoreLaunch({ task, sessionLaunchContext: {}, sessionLaunchOverrides: {},
    options }).sourceRecoveryEnvironmentInvalid, true, 'a replaced provider thread is refused');
});

// ---------------------------------------------------------------------------------------------
// The THIRD launch-time guard -- `resolveCreateLaunchParams`. A
// fresh rollback of a never-prompted cli-default source carries no resume selector and no model
// override, so the guard matches it on the argv's own `--session-id`; every shape that disagrees
// with the record is still refused with the same error.
// ---------------------------------------------------------------------------------------------
const RECOVERY_TAB = '5e55efc0-5e55-4359-83af-25bacb2127fb';
const RECOVERY_THREAD = 'thread-source';

function launchParamsCtx({ record = null, args, modelOverride } = {}) {
  const msg = { title: '', label: '', cmd: 'claude', args: [...args], cwd: '/tmp/proj', _isRestore: true };
  if (modelOverride !== undefined) msg._launchModelOverride = modelOverride;
  // The ONE sanctioned way to carry the private record: the module's own attach, keyed by the
  // restore message object itself (the same object the launch phase reads it back from).
  if (record) assert.equal(attachPrivateSourceRecoveryEnvironment(msg, record), true, 'the fixture record must be attachable');
  return {
    msg, ws: null, id: RECOVERY_TAB,
    preparedLaunchPlan: { args: [...args], resume: null, generation: 1 },
    serverConfig: { SHELL: '/bin/zsh', HOME: '/Users/example-x' }, cwd: '/tmp/proj', PORT: 3456,
    codexResumeCwdGuardEnabled: false, nativeAgentModelArgsEnabled: false, nativeModelArgsTraceEnabled: false,
    codexSandboxFlagEnabled: false, approvalHookSandboxFlagEnabled: false,
    wsSend: () => {}, detachOwnerMutation: () => {}, recordCodexResumeCwdMismatch: () => {},
    withCodexResumeCd: (list) => list, isResumeLaunchFn: () => false, prependMemdaBinToSessionPath: () => {},
    executionLocalityEnv: () => ({}), recordSessionDiagnostic: () => {},
  };
}

test('a fresh cli-default rollback passes the launch-parameter owner guard', () => {
  let savedHook;
  try {
    savedHook = process.env.CTM_APPROVAL_HOOK;
    process.env.CTM_APPROVAL_HOOK = '0'; // keep the approval-hook `--settings` pair out of the argv
    const ctx = launchParamsCtx({
      record: { ctmSessionId: RECOVERY_TAB, agent: 'claude', modelId: '', modelOrigin: 'cli-default',
        providerThreadId: RECOVERY_THREAD, environment: capturePrivateSourceEnvironment({ CLAUDE_CONFIG_DIR: '/tmp/source-home' }),
        freshRelaunch: true },
      args: ['--session-id', RECOVERY_THREAD],
    });
    const out = resolveCreateLaunchParams(ctx);
    assert.deepEqual(out.args, ['--session-id', RECOVERY_THREAD], 'the captured argv is relaunched verbatim');
    assert.equal(out.env.CLAUDE_CONFIG_DIR, '/tmp/source-home', 'the captured source environment is applied');
  } finally {
    if (savedHook === undefined) delete process.env.CTM_APPROVAL_HOOK;
    else process.env.CTM_APPROVAL_HOOK = savedHook;
  }
});

test('the launch-parameter owner guard still refuses every disagreeing shape', () => {
  const environment = capturePrivateSourceEnvironment({});
  const base = { ctmSessionId: RECOVERY_TAB, agent: 'claude', modelId: '', modelOrigin: 'cli-default',
    providerThreadId: RECOVERY_THREAD, environment };
  const mismatch = (ctx, label) => assert.throws(() => resolveCreateLaunchParams(ctx),
    (error) => error.code === 'source_recovery_environment_owner_mismatch', label);
  // (a) no fresh flag -> today's rule: the record names a thread and the plan carries no resume selector.
  mismatch(launchParamsCtx({ record: base, args: ['--session-id', RECOVERY_THREAD] }),
    '(a) freshRelaunch absent keeps the resume-shaped rule');
  // (b) the argv names a DIFFERENT thread than the record.
  mismatch(launchParamsCtx({ record: { ...base, freshRelaunch: true }, args: ['--session-id', 'other-thread'] }),
    '(b) the argv must name the record\'s own thread');
  // (c) the record carries a model the restore message never overrides.
  mismatch(launchParamsCtx({ record: { ...base, modelId: 'opus', modelOrigin: 'observed', freshRelaunch: true },
    args: ['--session-id', RECOVERY_THREAD] }), '(c) an observed model must be the one overridden');
  // (d) the message overrides a model the record does not carry.
  mismatch(launchParamsCtx({ record: { ...base, freshRelaunch: true }, args: ['--session-id', RECOVERY_THREAD],
    modelOverride: 'opus' }), '(d) an override the record does not carry is refused');
});

// ---------------------------------------------------------------------------------------------
// The SECOND launch-time guard, inside the exported
// `prepareProviderSession`. The guard sits before every dependency a launch needs, so the smallest
// seam is the exported function itself: `configure()` is given a deps object whose
// `beginCodexApprovalProxyPreparation` returns a truthy preparation, which the function hands back
// as `{ handled: true, result }` the instant the guard admits the launch. A refused launch returns
// `{ handled: false, providerState: null }` and records `source-recovery-environment-rejected`.
// No PTY, no proxy, no network, no spawn.
// ---------------------------------------------------------------------------------------------
function providerRecoveryGuardLaunch({ record = null, args, modelOverride, agent = 'claude' }) {
  const id = 'tab-recovery';
  const diagnostics = [];
  const msg = { _isRestore: true };
  if (modelOverride !== undefined) msg._launchModelOverride = modelOverride;
  if (record) assert.equal(attachPrivateSourceRecoveryEnvironment(msg, record), true, 'the fixture record must be attachable');
  sessionCreateProvider.configure(() => ({
    recordSessionDiagnostic: (sessionId, event, detail) => diagnostics.push({ sessionId, event, detail }),
    getDataDir: () => '/tmp',
    beginCodexApprovalProxyPreparation: () => ({ marker: 'prepared' }),
  }));
  const state = { id, cmd: agent === 'codex' ? 'codex' : 'claude', args: [...args], cwd: '/work',
    createAgentType: agent, msg, preparedLaunchPlan: { generation: 1, resume: null }, cols: 80, rows: 24,
    env: {}, ws: null, claudeResumeId: null, _injectedSessionId: null, restoreSeedSnapshot: null };
  return Promise.resolve(sessionCreateProvider.prepareProviderSession(state))
    .then((out) => ({ out, diagnostics }));
}

test('the provider-process recovery guard admits the fresh rollback and refuses the rest', async () => {
  const environment = capturePrivateSourceEnvironment({});
  const cliDefault = { ctmSessionId: 'tab-recovery', agent: 'claude', modelId: '', modelOrigin: 'cli-default',
    providerThreadId: RECOVERY_THREAD, environment };
  // (Shape) the argv names the source thread, the record says fresh, nothing is overridden.
  const admitted = await providerRecoveryGuardLaunch({ record: { ...cliDefault, freshRelaunch: true },
    args: ['--session-id', RECOVERY_THREAD] });
  assert.equal(admitted.out.handled, true, JSON.stringify(admitted.out));
  assert.deepEqual(admitted.out.result, { marker: 'prepared' }, 'the guard let the launch reach preparation');
  assert.deepEqual(admitted.diagnostics, [], 'nothing was rejected');
  // The empty-thread half of the fresh rule: a fresh relaunch carries NO resume selector at all, and
  // `launchProviderThreadId` answers '' for an argv with no `--session-id` (a fresh Codex rollback).
  const noSelector = await providerRecoveryGuardLaunch({ agent: 'codex',
    record: { ...cliDefault, agent: 'codex', freshRelaunch: true }, args: [] });
  assert.equal(noSelector.out.handled, true, JSON.stringify(noSelector.out));
  // (a) no fresh flag -> today's exact equality, which an empty launch thread can never satisfy.
  const stale = await providerRecoveryGuardLaunch({ record: cliDefault, args: [] });
  assert.equal(stale.out.handled, false, JSON.stringify(stale.out));
  assert.equal(stale.out.providerState, null);
  assert.deepEqual(stale.diagnostics.map((d) => d.event), ['source-recovery-environment-rejected']);
  // (b) the launch resolves a DIFFERENT thread than the record.
  const otherThread = await providerRecoveryGuardLaunch({ record: { ...cliDefault, freshRelaunch: true },
    args: ['--session-id', 'other-thread'] });
  assert.equal(otherThread.out.handled, false, JSON.stringify(otherThread.out));
  // (c) the record carries an observed model the message never overrides.
  const observedModel = await providerRecoveryGuardLaunch({
    record: { ...cliDefault, modelId: 'opus', modelOrigin: 'observed', freshRelaunch: true },
    args: ['--session-id', RECOVERY_THREAD] });
  assert.equal(observedModel.out.handled, false, JSON.stringify(observedModel.out));
  // (d) the message overrides a model the record does not carry.
  const unrecordedOverride = await providerRecoveryGuardLaunch({ record: { ...cliDefault, freshRelaunch: true },
    args: ['--session-id', RECOVERY_THREAD], modelOverride: 'opus' });
  assert.equal(unrecordedOverride.out.handled, false, JSON.stringify(unrecordedOverride.out));
});

// Owner scope revision: the queue's model/binary rules are scoped to the TL session
// itself. A queue Codex TL now prepares through the ordinary path -- no queue-only version probe and
// no forced denial argv -- while the queue TL's own Opus/Sol model pin and its late
// model/env/generation fences stay enforced.
async function queuePreparationProbe(agent, args) {
  const policy = require('../lib/queue-session-policy');
  const calls = { prepared: 0, binaryProbes: 0 };
  sessionCreateProvider.configure(() => ({
    getDataDir: () => '/tmp',
    beginCodexApprovalProxyPreparation: () => { calls.prepared++; return { marker: 'prepared' }; },
    resolveCodexLaunchVersion: async () => { calls.binaryProbes++; throw new Error('v4 needs no queue-only binary proof'); },
  }));
  const state = { id: 'queue-preparation-' + agent, cmd: agent, args: [...args], cwd: '/work',
    createAgentType: agent, msg: {}, preparedLaunchPlan: { generation: 1, resume: null },
    ptyStartupAttempt: {}, cols: 80, rows: 24, env: {}, ws: null };
  let error = null;
  await policy.runAutomaticRoot({ sessionId: state.id, agent }, async () => {
    try { await sessionCreateProvider.prepareProviderSession(state); } catch (caught) { error = caught; }
  });
  return { error, ...calls };
}

test('a queue Codex TL prepares on its Sol pin with no queue-only binary proof', async () => {
  const result = await queuePreparationProbe('codex', ['--model', 'gpt-6.1-sol']);
  assert.equal(result.error, null);
  assert.equal(result.prepared, 1, 'the ordinary preparation runs');
  assert.equal(result.binaryProbes, 0, 'the queue role no longer requires a Codex version probe');
});

test('queue explicit non-Opus Claude refuses before proxy preparation', async () => {
  const result = await queuePreparationProbe('claude', ['--model', 'claude-sonnet-5']);
  assert.equal(result.error?.code, 'queue_model_not_allowed');
  assert.equal(result.prepared, 0);
});

test('ordinary launch cannot acquire queue authority through public-looking fields', async () => {
  let probes = 0;
  sessionCreateProvider.configure(() => ({ getDataDir: () => '/tmp',
    beginCodexApprovalProxyPreparation: () => ({ marker: 'ordinary' }),
    resolveCodexLaunchVersion: async () => { probes++; throw new Error('must not probe'); },
  }));
  const result = await sessionCreateProvider.prepareProviderSession({ id: 'ordinary-denial-control',
    cmd: 'codex', args: [], cwd: '/work', createAgentType: 'codex',
    msg: { queueOrigin: true, codexVersion: 'claimed', _queuePolicy: true },
    preparedLaunchPlan: { generation: 1 }, env: {}, ws: null });
  assert.deepEqual(result.result, { marker: 'ordinary' });
  assert.equal(probes, 0);
});

test('queue final spawn rejects late model, environment and generation changes', async () => {
  const policy = require('../lib/queue-session-policy');
  await policy.runAutomaticRoot({ sessionId: 'queue-final-check', agent: 'claude' }, async () => {
    const receipt = await policy.prepareAttempt({ sessionId: 'queue-final-check', generation: 2, attempt: {} });
    const state = { id: 'queue-final-check', cmd: 'claude', args: ['--model', 'claude-opus-5-5'],
      cwd: '/work', createAgentType: 'claude', msg: {}, preparedLaunchPlan: { generation: 2 }, env: {} };
    let current = true;
    await policy.prepareLaunch(receipt, state, { isLaunchGenerationCurrent: () => current });
    const tuple = { cmd: 'claude', args: state.args, env: {}, cwd: '/work' };
    assert.deepEqual(policy.protectSpawn(receipt, tuple), { args: tuple.args, env: tuple.env });
    assert.throws(() => policy.assertReceipt(receipt, state.id, 3), { code: 'queue_origin_attempt_stale' });
    assert.throws(() => policy.protectSpawn(receipt, { ...tuple, cmd: 'other-cli' }), { code: 'queue_launch_changed' });
    assert.throws(() => policy.protectSpawn(receipt, { ...tuple, args: ['--model', 'claude-sonnet-5'] }),
      { code: 'queue_model_not_allowed' });
    assert.throws(() => policy.protectSpawn(receipt, { ...tuple, env: { ANTHROPIC_MODEL: 'claude-sonnet-5' } }),
      { code: 'queue_model_not_allowed' });
    current = false;
    assert.throws(() => policy.protectSpawn(receipt, tuple), { code: 'queue_origin_attempt_stale' });
    policy.abandonAttempt(receipt);
    assert.throws(() => policy.protectSpawn(receipt, tuple), { code: 'queue_origin_attempt_stale' });
  });
});

test('queue worker binds canonical argv through the existing bundle transform without a second CLI grammar', async () => {
  const policy = require('../lib/queue-session-policy');
  const { resolveWorkerLaunchParams } = require('../lib/create/resolve-launch-params');
  const { applyAgentBundleToSpawn } = require('../lib/agent-bundle/spawn');
  const launch = resolveWorkerLaunchParams({ agent: 'claude', alias: 'anthropic-oauth',
    model: 'claude-sonnet-5', token: 'fixture', proxyPort: 3459, briefPath: '/tmp/brief.md',
    reportPath: '/tmp/report.md', cwd: '/tmp', workerProfile: 'legacy', maxTurns: 60 });
  const db = { getSessionQueueOrigin: async id => id === 'queue-constructor-parent' ? {
    ctm_session_id: id, root_ctm_session_id: id, parent_ctm_session_id: '', birth_generation: 1,
    source_kind: 'automatic', evidence_sha256: '1'.repeat(64), owner_instance_id: 'fixture' } : null };
  await policy.runWorker({ sessionId: 'queue-constructor-worker', parentId: 'queue-constructor-parent', db,
    launch: policy.captureWorkerLaunch(launch) }, async () => {
    const receipt = await policy.prepareAttempt({ sessionId: 'queue-constructor-worker', generation: 1, attempt: {}, db });
    const state = { id: 'queue-constructor-worker', cmd: launch.cmd, args: launch.args, env: launch.env,
      cwd: '/tmp', createAgentType: 'claude', msg: { agentRole: 'worker' }, preparedLaunchPlan: { generation: 1 } };
    await policy.prepareLaunch(receipt, state, { isLaunchGenerationCurrent: () => true });
    const bundled = applyAgentBundleToSpawn({ launchArgs: launch.args, spawnEnv: launch.env, agentType: 'claude',
      agentRole: 'worker', bundle: { treeDir: '/fixture-bundle', projectRoots: [] }, cwd: '/tmp', homeDir: '/home' });
    policy.sealWorkerBundle(receipt, launch.args, bundled.launchArgs);
    const tuple = { cmd: launch.cmd, args: bundled.launchArgs, env: bundled.spawnEnv, cwd: '/tmp' };
    assert.deepEqual(policy.protectSpawn(receipt, tuple).args, bundled.launchArgs);
    assert.throws(() => policy.protectSpawn(receipt, { ...tuple, args: [...tuple.args, '--model', 'claude-opus-5-5'] }),
      { code: 'queue_launch_changed' });
    assert.throws(() => policy.protectSpawn(receipt, { ...tuple, env: { ...tuple.env, ANTHROPIC_MODEL: 'claude-opus-5-5' } }),
      { code: 'queue_launch_changed' });
    policy.sealWorkerBundle(receipt, [...launch.args, '--model', 'unproved'], bundled.launchArgs);
    assert.throws(() => policy.protectSpawn(receipt, tuple), { code: 'queue_launch_changed' });
  });
});


test('owner-certified restored children retain worker role and stored native selections without a transient capability', async () => {
  const policy = require('../lib/queue-session-policy');
  for (const source_kind of ['delegated', 'retained']) {
    for (const [agent, model] of [['claude', 'claude-sonnet-5'], ['codex', 'gpt-6-astra']]) {
      const id = `restored-child-${source_kind}-${agent}`;
      const row = { ctm_session_id: id, root_ctm_session_id: 'role-parent', parent_ctm_session_id: 'role-parent',
        source_kind, birth_generation: 1, owner_instance_id: 'fixture-owner', evidence_sha256: '2'.repeat(64) };
      const db = { getSessionQueueOrigin: async who => who === id ? row : null };
      const receipt = await policy.prepareAttempt({ sessionId: id, generation: 2, attempt: {}, db });
      const state = { id, cmd: agent, args: ['--model', model],
        env: { WORKER_FIXTURE_MARKER: 'original', ...(agent === 'claude' ? { ANTHROPIC_MODEL: model } : {}) }, cwd: '/work', createAgentType: agent,
        msg: { agentRole: 'worker' }, preparedLaunchPlan: { generation: 2 } };
      await policy.prepareLaunch(receipt, state, { isLaunchGenerationCurrent: () => true,
        resolveCodexLaunchVersion: () => assert.fail('a worker role does not impose queue-only binary rules') });
      const tuple = { cmd: state.cmd, args: [...state.args], env: { ...state.env }, cwd: state.cwd };
      assert.equal(policy.queueSessionRole(receipt.origin), 'worker');
      assert.deepEqual(policy.protectSpawn(receipt, tuple), { args: tuple.args, env: tuple.env });
      assert.deepEqual(state.args, ['--model', model]);
      assert.throws(() => policy.protectSpawn(receipt, { ...tuple, args: [...tuple.args, '--model', 'other'] }),
        { code: 'queue_launch_changed' });
      assert.throws(() => policy.protectSpawn(receipt, { ...tuple, env: { ...tuple.env, WORKER_FIXTURE_MARKER: 'late' } }),
        { code: 'queue_launch_changed' });
      policy.abandonAttempt(receipt);
    }
  }
});

test('retained roots are TL evidence while contradictory origin roles are refused as integrity failures', async () => {
  const policy = require('../lib/queue-session-policy');
  const root = { ctm_session_id: 'retained-tl-role', root_ctm_session_id: 'retained-tl-role',
    parent_ctm_session_id: '', source_kind: 'retained', birth_generation: 0,
    owner_instance_id: 'fixture-owner', evidence_sha256: '3'.repeat(64) };
  const receipt = await policy.prepareAttempt({ sessionId: root.ctm_session_id, generation: 1, attempt: {},
    db: { getSessionQueueOrigin: async () => root } });
  const state = { id: root.ctm_session_id, cmd: 'claude', args: ['--model', 'claude-sonnet-5'],
    env: {}, cwd: '/work', createAgentType: 'claude', msg: { agentRole: 'worker' },
    preparedLaunchPlan: { generation: 1 } };
  assert.equal(policy.queueSessionRole(receipt.origin), 'tl');
  await assert.rejects(policy.prepareLaunch(receipt, state, {}), { code: 'queue_origin_unproven' },
    'a public worker role cannot bypass the privately proven TL role');
  state.msg = {};
  await assert.rejects(policy.prepareLaunch(receipt, state, {}), { code: 'queue_model_not_allowed' });
  state.args = ['--model', 'claude-opus-5-5'];
  await policy.prepareLaunch(receipt, state, { isLaunchGenerationCurrent: () => true });
  const tuple = { cmd: state.cmd, args: state.args, env: state.env, cwd: state.cwd };
  assert.deepEqual(policy.protectSpawn(receipt, tuple), { args: tuple.args, env: tuple.env });
  policy.abandonAttempt(receipt);
  for (const row of [{ ...root, source_kind: 'delegated' },
    { ...root, source_kind: 'automatic', parent_ctm_session_id: 'some-parent' },
    { ...root, source_kind: 'retained', root_ctm_session_id: 'other-root', parent_ctm_session_id: root.ctm_session_id }]) {
    await assert.rejects(policy.prepareAttempt({ sessionId: row.ctm_session_id, generation: 1, attempt: {},
      db: { getSessionQueueOrigin: async () => row } }), { code: 'queue_origin_unproven' });
  }
});

test('an unmarked ordinary session never acquires a TL model rule from public role fields', async () => {
  const policy = require('../lib/queue-session-policy'), id = 'ordinary-role-claim';
  const receipt = await policy.prepareAttempt({ sessionId: id, generation: 1, attempt: {},
    db: { getSessionQueueOrigin: async () => null } });
  assert.equal(receipt, null);
  const state = { id, cmd: 'claude', args: ['--model', 'claude-sonnet-5'], env: {}, cwd: '/work',
    createAgentType: 'claude', msg: { agentRole: 'tl', queueOrigin: true }, preparedLaunchPlan: { generation: 1 } };
  await policy.prepareLaunch(receipt, state, {});
  const tuple = { cmd: state.cmd, args: state.args, env: state.env, cwd: state.cwd };
  assert.deepEqual(policy.protectSpawn(receipt, tuple), { args: tuple.args, env: tuple.env });
});

test('server-owned Codex version diagnostic proofs retain private identity independently of the TL model rule', async () => {
  const versions = require('../lib/codex-cli-version-cache');
  const floor = require('../lib/codex-harness-qualification').CODEX_NATIVE_SUBAGENT_DENY_MIN_VERSION;
  const proof = await versions.resolveCodexLaunchVersion(process.execPath, { probe: async () => floor });
  assert.equal(versions.isCodexLaunchVersionProof(proof), true);
  assert.equal(versions.isCodexLaunchVersionProof({ ...proof }), false, 'copied fields confer no private proof');
  assert.equal(versions.isCodexLaunchVersionProof({ binary: process.execPath, version: floor }), false);
});

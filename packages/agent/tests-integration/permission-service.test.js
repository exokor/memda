'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');

const {
  ASSISTANT_SAFE_ALLOW_TOOLS,
  PermissionService,
  clearPendingPermissions,
  WAIT_FOR_REPLY,
} = require('../coding/permission-service');
const {
  PermissionRulesStore,
  clearMemoryRules,
} = require('../coding/permission-rules-store');
const { StreamProcessor } = require('../coding/stream-processor');
const { expectedPermissionIntent } = require('@memda/shared/permission-intent');
const { waitFor } = require('../../../tools/wait-for');

function replyToRequest(service, request, reply) {
  const input = { requestId: request.id, ...reply };
  if (request.schemaVersion !== 2) return service.reply(input);
  const denied = ['deny', 'reject', 'rejected'].includes(String(reply.decision || reply.reply || ''));
  const alwaysUser = reply.mode === 'always_user' || reply.reply === 'allow_always_user';
  const alwaysProject = reply.mode === 'always_project'
    || ['always', 'allow_always', 'allow_always_project'].includes(reply.reply);
  return service.reply({
    ...input,
    schemaVersion: 2,
    resolutionId: reply.resolutionId || `resolution-${request.id}`,
    expected: expectedPermissionIntent(request.intent),
    decision: denied ? 'deny' : 'allow',
    mode: denied ? 'once' : (alwaysUser ? 'always_user' : (alwaysProject ? 'always_project' : 'once')),
  });
}

function v2Metadata(label, extra = {}) {
  return { turnId: `turn-${label}`, toolCallId: `call-${label}`, ...extra };
}

test('PermissionService resolves one-time replies', async () => {
  clearPendingPermissions();
  // No shrunk timeoutMs: the production default (permission-service.js:49
  // DEFAULT_TIMEOUT_MS = 5 min, used at :155) is the only timer here, and the
  // reply below is what resolves the ask.
  const service = new PermissionService();
  const promise = service.ask({
    sessionId: 's1',
    permission: 'bash',
    pattern: 'git push *',
    tool: 'run_shell',
  });
  const pending = service.list({ sessionId: 's1' });
  assert.equal(pending.length, 1);
  assert.equal(pending[0].permission, 'bash');
  assert.match(pending[0].permissionContextId, /^permctx_/);

  assert.equal(service.reply({ requestId: pending[0].id, reply: 'once', action: 'retry_unsandboxed' }), true);
  const result = await promise;
  assert.equal(result.decision, 'allow');
  assert.equal(result.reply, 'once');
  assert.equal(result.sandboxAction, 'retry_unsandboxed');
  assert.equal(result.permissionContextId, pending[0].permissionContextId);
});

test('PermissionService publishes actionable requests only after durable registration', async (t) => {
  clearPendingPermissions();
  // The "no approval timeout is consumed while registration is pending"
  // negative is proven on a FAKE clock (tick past the 20 ms timeout below)
  // instead of by waiting 30 ms of real time.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let finishRegistration;
  const registration = new Promise((resolve) => { finishRegistration = resolve; });
  const lifecycle = [];
  let registeredPayload = null;
  const service = new PermissionService({
    timeoutMs: 20,
    registrationRequired: () => true,
    registerEscalation: (payload) => {
      registeredPayload = payload;
      return registration;
    },
  });
  const result = service.ask({
    sessionId: 'registered-first', permission: 'bash', pattern: 'python3 -c *', tool: 'run_shell',
    metadata: {
      permissionSchemaVersion: 2,
      turnId: 'provider-turn', providerTurnId: 'provider-turn', runtimeTurnId: 'runtime-turn',
      ctmViewSessionId: 'ctm-view', memdaSessionId: 'registered-first',
      toolCallId: 'tool-call', actionHash: 'action', planHash: 'plan', decisionId: 'decision',
      evaluated: { class: 'heuristic_ask', reason: 'inline_generated_source' },
      actionPlan: { actions: [{ opaqueReason: 'inline_generated_source', dynamic: true }] },
      approvalOptions: ['allow_once', 'deny'],
    },
    onPermissionRegistering: (entry) => lifecycle.push(['registering', entry.actionable]),
    onPermissionAsked: (entry) => lifecycle.push(['asked', entry.actionable, entry.reasonCode, entry.reasonText]),
  });
  const pending = service.list({ sessionId: 'registered-first' })[0];
  assert.deepEqual(lifecycle, [['registering', false]]);
  assert.equal(registeredPayload.ctmViewSessionId, 'ctm-view');
  assert.equal(registeredPayload.memdaSessionId, 'registered-first');
  assert.equal(registeredPayload.providerTurnId, 'provider-turn');
  assert.equal(registeredPayload.runtimeTurnId, 'runtime-turn');
  // Advance the fake clock past the 20 ms approval timeout: a timer armed before
  // registration completed would have fired here.
  t.mock.timers.tick(30);
  assert.deepEqual(lifecycle, [['registering', false]], 'registration delay does not publish or consume approval timeout');

  finishRegistration(42);
  while (lifecycle.length < 2) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(lifecycle[1], [
    'asked', true, 'inline_generated_source',
    'This command runs inline source code and needs one-time approval.',
  ]);
  replyToRequest(service, pending, { reply: 'once' });
  assert.equal((await result).decision, 'allow');
  clearPendingPermissions();
});

test('PermissionService gives persistable v2 asks project/user always options in both intent and registration', async () => {
  clearPendingPermissions();
  let registration = null;
  const service = new PermissionService({
    timeoutMs: WAIT_FOR_REPLY,
    registrationRequired: () => true,
    registerEscalation: async (payload) => {
      registration = payload;
      return 73;
    },
  });
  const result = service.ask({
    sessionId: 'persistable-options',
    permission: 'bash',
    pattern: 'gws *',
    tool: 'run_shell',
    metadata: {
      permissionSchemaVersion: 2,
      turnId: 'provider-turn',
      runtimeTurnId: 'runtime-turn',
      toolCallId: 'tool-call',
      actionHash: 'action-hash',
      planHash: 'plan-hash',
      decisionId: 'decision-id',
      command: 'gws docs documents get --params {}',
      projectRoot: '/repo',
      evaluated: { class: 'policy_ask', reason: 'approval required' },
    },
  });
  const pending = await waitFor(() => service.list({ sessionId: 'persistable-options' })[0], {
    label: 'a pending permission request for persistable-options',
  });
  const expectedOptions = [
    'allow_once',
    'allow_always_project',
    'allow_always_user',
    'deny',
  ];
  assert.deepEqual(pending.intent.approvalOptions, expectedOptions);
  assert.deepEqual(registration.approvalOptions, expectedOptions);
  replyToRequest(service, pending, { reply: 'reject' });
  assert.equal((await result).decision, 'deny');
  clearPendingPermissions();
});

test('PermissionService fails closed when the registration policy probe throws', async () => {
  clearPendingPermissions();
  let asked = false;
  const service = new PermissionService({
    timeoutMs: 0,
    registrationRequired: () => { throw new Error('role probe unavailable'); },
    registerEscalation: async () => null,
  });
  void service.ask({
    sessionId: 'registration-policy-failure', permission: 'bash', pattern: 'python3 -c *',
    onPermissionAsked: () => { asked = true; },
  });
  // Wait on the state the assertions read — the failed registration attempt
  // reaching its retry state — instead of sleeping 20 ms of real time.
  await waitFor(
    () => service.list({ sessionId: 'registration-policy-failure' })[0]?.registrationState === 'retrying',
    { label: 'the broken registration probe to fail closed' },
  );
  const pending = service.list({ sessionId: 'registration-policy-failure' })[0];
  assert.equal(pending.actionable, false);
  assert.equal(asked, false);
  clearPendingPermissions();
});

test('PermissionService preserves heuristic class and one-time options on timeout', async (t) => {
  clearPendingPermissions();
  // The auto-deny timeout is the subject here: nobody replies, so drive the
  // production 10 ms timer on the FAKE clock instead of waiting it out.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const service = new PermissionService({ timeoutMs: 10 });
  const pending = service.ask({
    sessionId: 'heuristic-timeout',
    permission: 'bash',
    pattern: 'python3 -c *',
    tool: 'run_shell',
    metadata: {
      command: `python3 -c "import subprocess"`,
      evaluated: { class: 'heuristic_ask', source: 'heuristic', reason: 'wrapper approval required' },
    },
  });
  // Fire the production auto-deny timer on the fake clock, then await the ask.
  t.mock.timers.tick(10);
  const result = await pending;

  assert.equal(result.decision, 'deny');
  assert.equal(result.reply, 'timeout');
  assert.equal(result.code, 'MEMDA_SHELL_WRAPPER_ASK');
  assert.equal(result.class, 'heuristic_ask');
  assert.equal(result.persist_ban, true);
  assert.deepEqual(result.approval_options, ['allow_once', 'deny']);
});

test('PermissionService persists generalized project and user always rules', async () => {
  clearPendingPermissions();
  clearMemoryRules();
  const store = new PermissionRulesStore();
  const service = new PermissionService({ rulesStore: store });

  const projectPromise = service.ask({
    sessionId: 'scope-project', permission: 'bash', pattern: 'gws sheets *', tool: 'run_shell',
    metadata: { projectRoot: '/repo/a', commandTokens: ['gws', 'sheets', 'get', 'abc'] },
  });
  const projectPending = service.list({ sessionId: 'scope-project' })[0];
  assert.equal(service.reply({ requestId: projectPending.id, decision: 'allow', mode: 'always_project' }), true);
  assert.equal((await projectPromise).decision, 'allow');
  assert.equal(store.list('/repo/a')[0].pattern, 'gws *');

  const userPromise = service.ask({
    sessionId: 'scope-user', permission: 'bash', pattern: 'gws drive *', tool: 'run_shell',
    metadata: { projectRoot: '/repo/b', commandTokens: ['gws', 'drive', 'list'] },
  });
  const userPending = service.list({ sessionId: 'scope-user' })[0];
  assert.equal(service.reply({ requestId: userPending.id, decision: 'allow', mode: 'always_user' }), true);
  assert.equal((await userPromise).decision, 'allow');
  assert.equal(store.list('@user')[0].pattern, 'gws *');
  assert.equal(store.list('/repo/b').length, 0);
});

test('legacy always:true persists a project-scoped generalized rule', async () => {
  clearPendingPermissions();
  clearMemoryRules();
  const store = new PermissionRulesStore();
  const service = new PermissionService({ rulesStore: store });
  const promise = service.ask({
    sessionId: 'legacy-always', permission: 'bash', pattern: 'custom literal *', tool: 'run_shell',
    metadata: { projectRoot: '/repo/legacy', commandTokens: ['custom', 'literal', 'value'] },
  });
  const pending = service.list({ sessionId: 'legacy-always' })[0];
  assert.equal(service.reply({ requestId: pending.id, decision: 'allow', always: true }), true);
  await promise;
  assert.equal(store.list('/repo/legacy')[0].pattern, 'custom *');
});

test('PermissionService carries permission context through ask and reply events', async () => {
  clearPendingPermissions();
  clearMemoryRules();
  const events = new EventEmitter();
  const emitted = [];
  events.on('permission.asked', (payload) => emitted.push({ type: 'asked', payload }));
  events.on('permission.replied', (payload) => emitted.push({ type: 'replied', payload }));
  const service = new PermissionService({
    events,
    evaluatePermission: async () => ({
      decision: 'ask', reason: 'sensitive read',
      matchedRule: { permission: 'bash', pattern: '*', action: 'ask', source: 'test' },
    }),
  });

  const pendingResult = service.authorize({
    sessionId: 's1',
    tool: 'read_file',
    input: { file_path: '.env' },
    cwd: '/repo',
    projectRoot: '/repo',
    metadata: v2Metadata('context-events', { permissionContextId: 'permctx_test' }),
  });
  const request = await waitFor(() => service.list({ sessionId: 's1' })[0], {
    label: 'a pending permission request for s1',
  });

  assert.equal(request.permissionContextId, 'permctx_test');
  assert.equal(emitted[0].payload.permissionContextId, 'permctx_test');
  replyToRequest(service, request, { reply: 'once' });

  const result = await pendingResult;
  assert.equal(result.permissionContextId, 'permctx_test');
  assert.equal(emitted[1].payload.result.permissionContextId, 'permctx_test');
});

test('PermissionService reports ask lifecycle directly without an event bus', async () => {
  clearPendingPermissions();
  clearMemoryRules();
  const lifecycle = [];
  const service = new PermissionService({
    events: null,
    evaluatePermission: async () => ({
      decision: 'ask', reason: 'user approval required',
      matchedRule: { permission: 'bash', pattern: '*', action: 'ask', source: 'test' },
    }),
  });

  const resultPromise = service.authorize({
    sessionId: 'direct-lifecycle',
    tool: 'read_file',
    input: { file_path: '.env' },
    cwd: '/repo',
    projectRoot: '/repo',
    metadata: v2Metadata('direct-lifecycle', { toolCallId: 'call-direct' }),
    onPermissionAsked: (entry) => lifecycle.push(['asked', entry.id]),
    onPermissionResolved: (entry, result) => lifecycle.push(['resolved', entry.id, result.decision]),
  });
  const request = await waitFor(() => service.list({ sessionId: 'direct-lifecycle' })[0], {
    label: 'a pending permission request for direct-lifecycle',
  });
  assert.deepEqual(lifecycle, [['asked', request.id]]);
  replyToRequest(service, request, { reply: 'once' });

  assert.equal((await resultPromise).decision, 'allow');
  assert.deepEqual(lifecycle, [
    ['asked', request.id],
    ['resolved', request.id, 'allow'],
  ]);
});

test('PermissionService returns the exact approved action envelope and hash', async () => {
  const service = new PermissionService({
    evaluatePermission: async ({ envelope }) => ({
      decision: 'allow',
      actionHash: envelope.actionHash,
      trace: [{ gate: 'test', outcome: 'allow' }],
    }),
  });
  const result = await service.authorize({
    sessionId: 's1',
    tool: 'edit_file',
    input: { file_path: '/repo/src/a.js', old_string: 'a', new_string: 'b' },
    cwd: '/repo',
    projectRoot: '/repo',
    metadata: { toolCallId: 'call-1' },
  });

  assert.equal(result.decision, 'allow');
  assert.match(result.actionHash, /^[a-f0-9]{64}$/);
  assert.equal(result.envelope.actionHash, result.actionHash);
  assert.equal(result.envelope.callId, 'call-1');
});

test('PermissionService persists always replies and reuses them', async () => {
  clearPendingPermissions();
  clearMemoryRules();
  const rulesStore = new PermissionRulesStore();
  const service = new PermissionService({
    rulesStore,
    evaluatePermission: async () => ({
      decision: 'ask', reason: 'test ask',
      matchedRule: { permission: 'bash', pattern: '*', action: 'ask', source: 'test' },
    }),
  });

  const promise = service.ask({
    sessionId: 's1',
    permission: 'read',
    pattern: '/repo/.env',
    tool: 'read_file',
    metadata: { projectRoot: '/repo' },
  });
  const request = service.list({ sessionId: 's1' })[0];
  service.reply({ requestId: request.id, reply: 'always', message: 'trusted fixture' });
  assert.equal((await promise).decision, 'allow');

  const result = await service.authorize({
    sessionId: 's1',
    tool: 'read_file',
    input: { file_path: '.env' },
    cwd: '/repo',
    projectRoot: '/repo',
  });
  assert.equal(result.decision, 'allow');
});

test('PermissionService generalizes always approvals within the command arity prefix', async () => {
  clearPendingPermissions();
  clearMemoryRules();
  const rulesStore = new PermissionRulesStore();
  const service = new PermissionService({
    rulesStore,
    evaluatePermission: async () => ({
      decision: 'ask', reason: 'test ask',
      matchedRule: { permission: 'bash', pattern: '*', action: 'ask', source: 'test' },
    }),
  });

  const first = service.authorize({
    sessionId: 's1',
    tool: 'run_shell',
    input: { command: 'git status' },
    cwd: '/repo',
    projectRoot: '/repo',
    metadata: v2Metadata('generalize-first'),
  });
  const request = await waitFor(() => service.list({ sessionId: 's1' })[0], {
    label: 'a pending permission request for s1',
  });
  assert.match(request.fingerprint, /^approval:/);
  replyToRequest(service, request, { reply: 'always', message: 'allow this exact command' });
  assert.equal((await first).decision, 'allow');

  const same = await service.authorize({
    sessionId: 's1',
    tool: 'run_shell',
    input: { command: 'git status' },
    cwd: '/repo',
    projectRoot: '/repo',
    timeoutMs: 0,
  });
  assert.equal(same.decision, 'allow');

  const samePrefix = await service.authorize({
    sessionId: 's1',
    tool: 'run_shell',
    input: { command: 'git status --short' },
    cwd: '/repo',
    projectRoot: '/repo',
    timeoutMs: 0,
  });
  assert.equal(samePrefix.decision, 'allow');

  // 'git log' shares no arity prefix with the persisted 'git status *' rule, so it
  // must NOT be auto-resolved by it — it has to fall through to a fresh ask. Using
  // timeoutMs: 0 here would be a false positive: on a host with an OS sandbox
  // available (MEMDA_UNLISTED_SANDBOX_FIRST, on by default), any unlisted headless
  // command gets auto-allowed via the sandbox path regardless of rule coverage,
  // which can't distinguish "covered by a generalized rule" from "no rule at all".
  // WAIT_FOR_REPLY forces the real signal we care about: does the rule cover it.
  const differentPromise = service.authorize({
    sessionId: 's1',
    tool: 'run_shell',
    input: { command: 'git log' },
    cwd: '/repo',
    projectRoot: '/repo',
    timeoutMs: WAIT_FOR_REPLY,
    metadata: v2Metadata('generalize-different'),
  });
  const differentRequest = await waitFor(() => service.list({ sessionId: 's1' })[0], {
    label: 'a pending permission request for s1',
  });
  assert.equal(differentRequest.pattern, 'git log *');
  replyToRequest(service, differentRequest, { reply: 'reject', message: 'not covered by the git status rule' });
  const different = await differentPromise;
  assert.equal(different.decision, 'deny');
});

test('PermissionService registers a park with CTM so it surfaces in the shared Pending tab', async () => {
  clearPendingPermissions();
  clearMemoryRules();
  const checker = require('../tools/permission-checker');
  const calls = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push({ url: String(url), body: JSON.parse(opts.body) });
    return { ok: true, json: async () => ({ ok: true, rowId: 42 }) };
  };
  checker.configure({ ctmUrl: 'http://localhost:59999', ctmToken: '' });
  try {
    const service = new PermissionService({
      timeoutMs: WAIT_FOR_REPLY,
      evaluatePermission: async ({ envelope }) => ({
        decision: 'ask',
        reason: 'needs approval',
        riskLevel: 'medium',
        actionHash: envelope.actionHash,
        trace: [{ gate: 'posture', outcome: 'ask', source: 'cautious', reason: 'review' }],
        degraded: true,
        scope: 'once',
      }),
    });
    const pendingResult = service.authorize({
      sessionId: 's-reg', tool: 'run_shell', input: { command: 'terraform apply' },
      cwd: '/repo', projectRoot: '/repo', mode: 'build', metadata: v2Metadata('register'),
    });
    const req = await waitFor(() => service.list({ sessionId: 's-reg' })[0], {
      label: 'a pending permission request for s-reg',
    });
    // The park was registered with CTM, carrying the SAME request id used to unpark.
    const reg = calls.find((c) => c.url.includes('/api/permissions/memda-register'));
    assert.ok(reg, 'should POST the park to CTM memda-register');
    assert.equal(reg.body.request_id, req.id);
    assert.equal(reg.body.command, 'terraform apply');
    assert.match(reg.body.action_hash, /^[a-f0-9]{64}$/);
    assert.equal(reg.body.scope, 'once');
    assert.equal(reg.body.degraded, true);
    assert.equal(reg.body.trace[0].gate, 'posture');
    // Resolving it (locally or via the CTM callback to the same id) unparks the turn.
    replyToRequest(service, req, { reply: 'once' });
    assert.equal((await pendingResult).decision, 'allow');
  } finally {
    global.fetch = origFetch;
    checker.configure({ ctmUrl: '', ctmToken: '' });
  }
});

test('PermissionService cascade: replying "always" auto-resolves a sibling parked request covered by the new rule', async () => {
  // The self-heal for "parked forever even though a rule now allows it": two
  // commands sharing the `mkdir *` prefix both park; approving one with "always"
  // mints a `mkdir *` rule that must cascade-resolve the OTHER (different args,
  // so a different fingerprint — the old exact-fingerprint path would NOT have).
  clearPendingPermissions();
  clearMemoryRules();
  const rulesStore = new PermissionRulesStore();
  const service = new PermissionService({
    rulesStore,
    timeoutMs: WAIT_FOR_REPLY,
    evaluatePermission: async () => ({
      decision: 'ask', reason: 'test ask',
      matchedRule: { permission: 'bash', pattern: '*', action: 'ask', source: 'test' },
    }),
  });

  const first = service.authorize({
    sessionId: 's-casc', tool: 'run_shell', input: { command: 'mkdir -p build' },
    cwd: '/repo', projectRoot: '/repo', mode: 'build', metadata: v2Metadata('cascade-first'),
  });
  const second = service.authorize({
    sessionId: 's-casc', tool: 'run_shell', input: { command: 'mkdir -p dist' },
    cwd: '/repo', projectRoot: '/repo', mode: 'build', metadata: v2Metadata('cascade-second'),
  });
  // Both park.
  await waitFor(() => service.list({ sessionId: 's-casc' })[0], {
    label: 'a pending permission request for s-casc',
  });
  assert.equal(service.list({ sessionId: 's-casc' }).length, 2, 'both requests should be parked');

  const pending = service.list({ sessionId: 's-casc' });
  // Approve ONE with "always" → mints `mkdir *` and cascades to the sibling.
  replyToRequest(service, pending[0], { reply: 'always', message: 'trust mkdir here' });

  assert.equal((await first).decision, 'allow');
  assert.equal((await second).decision, 'allow', 'the sibling auto-resolved via cascade');
  assert.equal(service.list({ sessionId: 's-casc' }).length, 0, 'nothing should remain parked');
});

test('PermissionService cascade: reEvaluatePending() resolves a park once its check starts allowing (CTM rule added)', async () => {
  // Models CTM adding a Permission Manager allow rule for a parked command: the
  // public reEvaluatePending() re-runs the (now-allowing) check and unparks it,
  // with no background poller — this is what self-heals a long-parked command.
  clearPendingPermissions();
  clearMemoryRules();
  let decision = 'ask';
  const service = new PermissionService({
    timeoutMs: WAIT_FOR_REPLY,
    evaluatePermission: async () => ({
      decision,
      reason: 'flips to allow when CTM rule lands',
      matchedRule: decision === 'ask'
        ? { permission: 'bash', pattern: 'terraform *', action: 'ask', source: 'ctm' }
        : { permission: 'bash', pattern: 'terraform *', action: 'allow', source: 'ctm' },
    }),
  });
  const result = service.authorize({
    sessionId: 's-ctm', tool: 'run_shell', input: { command: 'terraform plan' },
    cwd: '/repo', projectRoot: '/repo', mode: 'build', metadata: v2Metadata('reevaluate'),
  });
  await waitFor(() => service.list({ sessionId: 's-ctm' })[0], {
    label: 'a pending permission request for s-ctm',
  });
  assert.equal(service.list({ sessionId: 's-ctm' }).length, 1, 'parked while the check says ask');

  // CTM mints an allow rule → its check now allows → re-evaluate unparks it.
  decision = 'allow';
  await service.reEvaluatePending({ sessionId: 's-ctm' });

  assert.equal((await result).decision, 'allow');
  assert.equal(service.list({ sessionId: 's-ctm' }).length, 0, 'the parked request self-healed');
});

test('PermissionService does not let always approvals bypass hard denials', async () => {
  clearPendingPermissions();
  clearMemoryRules();
  const rulesStore = new PermissionRulesStore();
  rulesStore.addAlways({
    projectRoot: '/repo',
    permission: 'bash',
    pattern: 'rm *',
    tool: 'run_shell',
  });
  const service = new PermissionService({
    rulesStore,
    evaluatePermission: async () => ({ decision: 'deny', reason: 'destructive command' }),
  });

  const result = await service.authorize({
    sessionId: 's1',
    tool: 'run_shell',
    input: { command: 'rm -rf build' },
    cwd: '/repo',
    projectRoot: '/repo',
  });
  assert.equal(result.decision, 'deny');
  assert.equal(result.reason, 'destructive command');
});

test('PermissionService preserves an explicit ask rule for opaque process-launch wrappers', async () => {
  clearPendingPermissions();
  clearMemoryRules();
  const service = new PermissionService({
    timeoutMs: WAIT_FOR_REPLY,
    evaluatePermission: async () => ({
      decision: 'ask', source: 'rules', class: 'heuristic_ask', reason: 'explicit wrapper review',
      matchedRule: { permission: 'bash', pattern: 'node *', action: 'ask', source: 'project' },
    }),
  });

  const authorization = service.authorize({
    sessionId: 's-wrapper',
    tool: 'run_shell',
    input: { command: `node -e "require('child_process').execFileSync('ssh', ['example.test'])"` },
    cwd: '/repo',
    projectRoot: '/repo',
    headless: false,
    metadata: v2Metadata('wrapper'),
  });

  const pending = await waitFor(() => service.list({ sessionId: 's-wrapper' })[0], {
    label: 'a pending permission request for s-wrapper',
  });
  assert.equal(pending.metadata.evaluated.class, 'heuristic_ask');
  assert.deepEqual(pending.metadata.approvalOptions, ['allow_once', 'deny']);
  replyToRequest(service, pending, { reply: 'reject' });
  const result = await authorization;
  assert.equal(result.decision, 'deny');
  assert.equal(result.code, 'MEMDA_SHELL_WRAPPER_ASK');
  assert.equal(service.list({ sessionId: 's-wrapper' }).length, 0);
});

test('PermissionService returns rejection to callers', async () => {
  clearPendingPermissions();
  clearMemoryRules();
  const service = new PermissionService({
    evaluatePermission: async () => ({
      decision: 'ask', reason: 'sensitive read',
      matchedRule: { permission: 'bash', pattern: '*', action: 'ask', source: 'test' },
    }),
  });

  const pendingResult = service.authorize({
    sessionId: 's1',
    tool: 'read_file',
    input: { file_path: '.env' },
    cwd: '/repo',
    projectRoot: '/repo',
    metadata: v2Metadata('rejection'),
  });
  const request = await waitFor(() => service.list({ sessionId: 's1' })[0], {
    label: 'a pending permission request for s1',
  });
  replyToRequest(service, request, { reply: 'reject', message: 'do not read secrets' });

  const result = await pendingResult;
  assert.equal(result.decision, 'deny');
  assert.equal(result.message, 'do not read secrets');
});

test('PermissionService reply CAS accepts exact retries and rejects a conflicting decision', async () => {
  clearPendingPermissions();
  const service = new PermissionService({
    timeoutMs: WAIT_FOR_REPLY,
    evaluatePermission: async () => ({
      decision: 'ask', reason: 'needs approval',
      matchedRule: { permission: 'bash', pattern: '*', action: 'ask', source: 'test' },
    }),
  });
  const pendingResult = service.authorize({
    sessionId: 's-cas', tool: 'run_shell', input: { command: 'custom-safe-command' },
    cwd: '/repo', projectRoot: '/repo', headless: false, metadata: v2Metadata('cas'),
  });
  const request = await waitFor(() => service.list({ sessionId: 's-cas' })[0], {
    label: 'a pending permission request for s-cas',
  });

  const first = replyToRequest(service, request, { reply: 'allow_once', returnOutcome: true });
  const duplicate = replyToRequest(service, request, { reply: 'allow_once', returnOutcome: true });
  const conflict = replyToRequest(service, request, { reply: 'deny', returnOutcome: true });

  assert.equal(first.ok, true);
  assert.equal(first.decision, 'allow');
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.decision, 'allow');
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'idempotency_conflict');
  const resolved = await pendingResult;
  assert.equal(resolved.decision, 'allow');
  assert.equal(resolved.reply, 'once');
  assert.equal(resolved.permissionContextId, request.permissionContextId);
  assert.equal(duplicate.permissionContextId, resolved.permissionContextId);
});

test('StreamProcessor surfaces rejected permissions as tool errors', async () => {
  clearPendingPermissions();
  clearMemoryRules();
  const permissionService = new PermissionService({
    evaluatePermission: async () => ({
      decision: 'ask', reason: 'sensitive read',
      matchedRule: { permission: 'bash', pattern: '*', action: 'ask', source: 'test' },
    }),
  });
  const provider = {
    type: 'fake',
    async *chatStream() {
      yield { type: 'tool_call', data: { id: 'tc-1', name: 'read_file', input: { file_path: '.env' } } };
      yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
    },
  };
  const processor = new StreamProcessor({
    provider,
    model: 'fake-1',
    permissionService,
    toolExecutor: async () => ({ content: 'should not run' }),
  });

  const run = processor.runTurn({
    sessionId: 's-stream', cwd: '/repo', messages: [{ role: 'user', content: 'read env' }],
    tools: [{ name: 'read_file', input_schema: { type: 'object' } }],
  });
  const request = await waitFor(() => permissionService.list({ sessionId: 's-stream' })[0], {
    label: 'a pending permission request for s-stream',
  });
  replyToRequest(permissionService, request, { reply: 'reject', message: 'no' });
  const result = await run;

  assert.equal(result.status, 'finished');
  assert.deepEqual(result.errors, []);
  assert.equal(result.next, 'continue');
  assert.equal(result.toolErrors.length, 1);
  assert.match(result.toolErrors[0], /Permission denied/);
  assert.equal(result.toolResults[0].error.includes('Permission denied'), true);
});

test('Memda permission API lists and replies to pending requests', async () => {
  clearPendingPermissions();
  const api = require('../api-memda');
  const promise = api._permissionRegistry.ask({
    sessionId: 'api-s',
    permission: 'bash',
    pattern: 'git push *',
    tool: 'run_shell',
  });

  const listed = await callApi(api, 'GET', '/api/memda/permissions?session_id=api-s');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.data.length, 1);

  const requestId = listed.body.data[0].id;
  const replied = await callApi(api, 'POST', `/api/memda/permissions/${requestId}/reply`, { reply: 'once' });
  assert.equal(replied.status, 200);
  assert.equal(replied.body.ok, true);
  assert.equal(replied.body.resumed, true);
  assert.equal((await promise).decision, 'allow');
});

test('Memda permission API surfaces a live persist-ban refusal without undoing allow-once', async () => {
  clearPendingPermissions();
  const api = require('../api-memda');
  const promise = api._permissionRegistry.ask({
    sessionId: 'api-persist-ban',
    permission: 'bash',
    pattern: 'python3 -c *',
    tool: 'run_shell',
    metadata: { projectRoot: '/tmp/api-persist-ban', commandTokens: ['python3', '-c', 'print(1)'] },
  });
  const requestId = api._permissionRegistry.list({ sessionId: 'api-persist-ban' })[0].id;
  const replied = await callApi(api, 'POST', `/api/memda/permissions/${requestId}/reply`, { reply: 'always_project' });
  assert.equal(replied.status, 200);
  assert.equal(replied.body.resumed, true);
  assert.equal(replied.body.persistRefused, true);
  assert.equal(replied.body.persistReason, 'persist_ban');
  const result = await promise;
  assert.equal(result.decision, 'allow');
  assert.equal(result.persistRefused, true);
});

// An orphaned card has no authoritative live intent. Browser-supplied command text
// must never recreate approval authority or persist a standing rule.
test('reply to an orphaned permId expires without persisting browser-derived rules', async () => {
  clearPendingPermissions();
  const api = require('../api-memda');
  const { PermissionRulesStore } = require('../coding/permission-rules-store');
  const projectRoot = '/tmp/orphan-resume-test';
  const store = new PermissionRulesStore();
  // Clean slate for this project root.
  const before = store.findAlways({ projectRoot, permission: 'bash', pattern: 'cp *', tool: 'run_shell' });
  assert.equal(before, null, 'precondition: no cp rule yet');

  // ORPHAN + always + command -> gone, no rule, not resumed.
  const always = await callApi(api, 'POST', '/api/memda/permissions/perm_gone1/reply',
    { reply: 'always', command: 'cp -R /tmp/a /tmp/b', tool: 'run_shell', projectRoot });
  assert.equal(always.status, 410);
  assert.equal(always.body.resumed, false);
  assert.equal(always.body.orphaned, true);
  assert.equal(always.body.ok, false);
  const rule = store.findAlways({ projectRoot, permission: 'bash', pattern: 'cp *', tool: 'run_shell' });
  assert.equal(rule, null, 'browser command text must not mint a rule for an orphan');

  // ORPHAN + once -> gone, nothing persisted (no live turn, no rule).
  const once = await callApi(api, 'POST', '/api/memda/permissions/perm_gone2/reply',
    { reply: 'once', command: 'rm -rf /tmp/x', tool: 'run_shell', projectRoot });
  assert.equal(once.status, 410);
  assert.equal(once.body.resumed, false);
  assert.equal(once.body.orphaned, true);
  assert.equal(once.body.ok, false);
  const rmRule = store.findAlways({ projectRoot, permission: 'bash', pattern: 'rm *', tool: 'run_shell' });
  assert.equal(rmRule, null, 'once must NOT persist a rule');

  const wrapperAlways = await callApi(api, 'POST', '/api/memda/permissions/perm_gone3/reply', {
    reply: 'always', command: `python3 -c 'print(1)'`, tool: 'run_shell', projectRoot,
  });
  assert.equal(wrapperAlways.status, 410);
  assert.equal(wrapperAlways.body.ok, false);
});

function callApi(api, method, apiPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? '' : JSON.stringify(body);
    const req = Readable.from(payload ? [Buffer.from(payload)] : []);
    req.method = method;
    req.headers = { 'content-type': 'application/json' };
    const chunks = [];
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      writeHead(status, headers) {
        this.statusCode = status;
        Object.assign(this.headers, headers || {});
      },
      write(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      },
      end(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null });
        } catch (err) {
          reject(err);
        }
      },
    };
    try {
      api.handleMemdaApi(req, res, new URL(apiPath, 'http://localhost'));
    } catch (err) {
      reject(err);
    }
  });
}

test('PermissionService with WAIT_FOR_REPLY never auto-denies; stays pending until reply', async (t) => {
  clearPendingPermissions();
  // Advance a FAKE clock past any threshold an (incorrectly armed) auto-deny
  // timer could use, instead of waiting 60 ms of real time for it to fire.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const service = new PermissionService({ timeoutMs: WAIT_FOR_REPLY });
  const promise = service.ask({
    sessionId: 's-wait',
    permission: 'bash',
    pattern: 'test *',
    tool: 'run_shell',
  });
  t.mock.timers.tick(3_600_000);
  const pending = service.list({ sessionId: 's-wait' });
  assert.equal(pending.length, 1, 'request must still be pending, not auto-denied');

  service.reply({ requestId: pending[0].id, reply: 'once' });
  const result = await promise;
  assert.equal(result.decision, 'allow');
  assert.equal(result.reply, 'once');
});

test('assistant-safe permission profile enforces the former chat read-tool allow rules', async () => {
  clearPendingPermissions();
  let evaluations = 0;
  const service = new PermissionService({
    permissionProfile: 'assistant-safe',
    evaluatePermission: async () => {
      evaluations += 1;
      return { decision: 'deny', reason: 'should not evaluate an allow-rule tool' };
    },
  });

  assert.equal(ASSISTANT_SAFE_ALLOW_TOOLS.has('read_file'), true);
  const result = await service.authorize({
    sessionId: 'chat-profile',
    tool: 'read_file',
    input: { file_path: 'README.md' },
    cwd: '/repo',
    projectRoot: '/repo',
  });

  assert.equal(result.decision, 'allow');
  assert.equal(result.source, 'permission_profile');
  assert.equal(result.permissionProfile, 'assistant-safe');
  assert.equal(evaluations, 0);
});

test('PermissionService still auto-denies when given a positive timeout (headless/automated)', async (t) => {
  clearPendingPermissions();
  // The auto-deny timeout is the subject: drive the production 20 ms timer on
  // the FAKE clock instead of waiting it out.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const service = new PermissionService({ timeoutMs: 20 });
  const pending = service.ask({
    sessionId: 's-timeout',
    permission: 'bash',
    pattern: 'test *',
    tool: 'run_shell',
  });
  // Fire the production auto-deny timer on the fake clock, then await the ask.
  t.mock.timers.tick(20);
  const result = await pending;
  assert.equal(result.decision, 'deny');
  assert.equal(result.reply, 'timeout');
  assert.match(result.message, /timed out/i);
});

test('authorize() with WAIT_FOR_REPLY default routes interactive requests to a wait (not headless deny)', async () => {
  clearPendingPermissions();
  const service = new PermissionService({
    timeoutMs: WAIT_FOR_REPLY,
    evaluatePermission: async () => ({
      decision: 'ask', reason: 'needs approval',
      matchedRule: { permission: 'bash', pattern: '*', action: 'ask', source: 'test' },
    }),
  });
  const pendingResult = service.authorize({
    sessionId: 's-auth',
    tool: 'run_shell',
    input: { command: 'test -d /tmp && echo ok' },
    cwd: '/repo',
    projectRoot: '/repo',
    headless: false,
    metadata: v2Metadata('wait-default'),
  });
  // Must become a pending interactive request, not an immediate headless deny:
  // wait on the state the next assertion reads instead of sleeping 40 ms.
  await waitFor(() => service.list({ sessionId: 's-auth' }).length === 1, {
    label: 'the interactive request to park for a reply',
  });
  const pending = service.list({ sessionId: 's-auth' });
  assert.equal(pending.length, 1, 'interactive request should wait, not auto-resolve');
  replyToRequest(service, pending[0], { reply: 'once' });
  assert.equal((await pendingResult).decision, 'allow');
});

test('StreamProcessor surfaces a pending permission as a waiting lane + durable card, cleared on reply', async () => {
  clearPendingPermissions();
  clearMemoryRules();
  const events = new EventEmitter();
  const permissionService = new PermissionService({
    events,
    timeoutMs: -1, // WAIT_FOR_REPLY (interactive: no auto-deny)
    evaluatePermission: async () => ({
      decision: 'ask', reason: 'needs approval',
      matchedRule: { permission: 'bash', pattern: '*', action: 'ask', source: 'test' },
    }),
  });
  const parts = [];
  const transcript = {
    appendPart: async (p) => { parts.push(p); },
    appendLaneEvent: async () => {},
  };
  const laneEvents = [];
  const liveEvents = [];
  const provider = {
    type: 'fake',
    async *chatStream() {
      yield { type: 'tool_call', data: { id: 'tc-perm', name: 'run_shell', input: { command: 'cp -R a b' } } };
      yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
    },
  };
  const processor = new StreamProcessor({
    provider,
    model: 'fake-1',
    permissionService,
    transcript,
    toolExecutor: async () => ({ content: 'ran' }),
  });
  processor.on('event', (ev) => {
    if (ev.type === 'lane_event') laneEvents.push(ev.data);
    if (ev.type === 'permission_request' || ev.type === 'permission_resolved') liveEvents.push(ev);
  });

  const run = processor.runTurn({
    sessionId: 's-perm-ux', cwd: '/repo', messages: [{ role: 'user', content: 'copy' }],
    tools: [{ name: 'run_shell', input_schema: { type: 'object' } }],
  });
  const request = await waitFor(() => permissionService.list({ sessionId: 's-perm-ux' })[0], {
    label: 'a pending permission request for s-perm-ux',
  });

  // While pending: lane flips to waiting + a durable, actionable card part exists.
  assert.ok(laneEvents.some((e) => e.name === 'session.waiting'), 'should emit a session.waiting lane event while pending');
  const reqPart = parts.find((p) => p.partType === 'permission_request');
  assert.ok(reqPart, 'should persist a durable permission_request part');
  assert.equal(reqPart.data.permId, request.id);
  assert.equal(reqPart.data.command, 'cp -R a b');
  assert.equal(reqPart.data.tool, 'run_shell');

  // While pending: a live permission_request event lets a watching client render
  // the card without waiting for reload (shape matches renderPermissionCard).
  const liveReq = liveEvents.find((e) => e.type === 'permission_request');
  assert.ok(liveReq, 'should emit a live permission_request event');
  assert.equal(liveReq.permId, request.id);
  assert.equal(liveReq.tool, 'run_shell');
  assert.equal(liveReq.command, 'cp -R a b');

  replyToRequest(permissionService, request, { reply: 'once' });
  await run;

  // On reply: the card is resolved and the lane returns to running.
  assert.ok(
    parts.some((p) => p.partType === 'permission_resolved' && p.data.permId === request.id && p.data.decision === 'allow'),
    'should persist a permission_resolved part',
  );
  assert.ok(laneEvents.some((e) => e.name === 'session.running'), 'should return the lane to running after reply');
  // And a live permission_resolved event clears the card without a reload.
  const liveResolved = liveEvents.find((e) => e.type === 'permission_resolved');
  assert.ok(liveResolved, 'should emit a live permission_resolved event');
  assert.equal(liveResolved.permId, request.id);
  assert.equal(liveResolved.decision, 'allow');
});

test('StreamProcessor does not emit waiting lane or card for auto-allowed tools (no flicker)', async () => {
  clearPendingPermissions();
  clearMemoryRules();
  const events = new EventEmitter();
  const permissionService = new PermissionService({
    events,
    timeoutMs: -1,
    evaluatePermission: async () => ({ decision: 'allow', reason: 'safe' }),
  });
  const parts = [];
  const transcript = { appendPart: async (p) => { parts.push(p); }, appendLaneEvent: async () => {} };
  const laneEvents = [];
  const provider = {
    type: 'fake',
    async *chatStream() {
      yield { type: 'tool_call', data: { id: 'tc-ok', name: 'run_shell', input: { command: 'echo hi' } } };
      yield { type: 'finish', data: { stopReason: 'tool_use', usage: { input: 1, output: 1 } } };
    },
  };
  let executions = 0;
  const processor = new StreamProcessor({
    provider,
    model: 'fake-1',
    permissionService,
    transcript,
    toolExecutor: async () => { executions += 1; return { content: 'hi' }; },
  });
  processor.on('event', (ev) => { if (ev.type === 'lane_event') laneEvents.push(ev.data); });

  const result = await processor.runTurn({
    sessionId: 's-auto', cwd: '/repo', messages: [{ role: 'user', content: 'echo' }],
    tools: [{ name: 'run_shell', input_schema: { type: 'object' } }],
  });

  assert.equal(laneEvents.some((e) => e.name === 'session.waiting'), false, 'auto-allowed tool must not flip the lane to waiting');
  assert.equal(parts.some((p) => p.partType === 'permission_request'), false, 'auto-allowed tool must not surface a card');
  assert.equal(executions, 1, 'auto-allowed tool should execute exactly once');
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.toolErrors, []);
});

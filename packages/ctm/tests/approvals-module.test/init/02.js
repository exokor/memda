'use strict';
const S = require('../state');
const pmakeDeps = require('../parts/01-make-deps');
const assert = require('node:assert/strict');
const test = require('node:test');
const crypto = require('node:crypto');



test('human input still rejects an in-flight auto decision before flushing a deferred clear', async () => {
  const session = { id: 's-clear-human', cmd: 'codex', clients: [] };
  const broadcasts = [];
  const settlements = [];
  let humanGeneration = 0;
  let captureDecision;
  let finishCheck;
  const deps = pmakeDeps.makeDeps({
    sessions: new Map([[session.id, session]]),
    broadcastToSession: (_sessionId, _session, payload) => broadcasts.push(payload),
    runtimeApprovals: {
      ...pmakeDeps.makeDeps().runtimeApprovals,
      nextShadowRuntimeApprovalId: () => 'shadow:clear-human',
      recordRuntimeApprovalRequested: async (_db, input) => ({ record: { approvalId: input.approvalId, status: 'pending' } }),
      recordRuntimeApprovalResolved: async (_db, approvalId, patch) => {
        settlements.push({ approvalId, patch });
        return { record: { approvalId, status: patch.status } };
      },
    },
  });
  deps.approvalAgent = {
    ...deps.approvalAgent,
    humanInputGeneration: () => humanGeneration,
    classifyProviderInteraction: () => ({
      valid: true,
      context: { toolName: 'Network', command: 'example.invalid' },
      interaction: { promptId: 'human-prompt', providerId: 'codex' },
    }),
    handleApprovalCheck: (_sessionId, _session, _text, broadcast) => {
      captureDecision = broadcast;
      return new Promise(resolve => { finishCheck = resolve; });
    },
  };
  const approvals = S.createApprovals(deps);
  approvals.handleApprovalDetection(session.id, 'live approval frame', 'codex', 'realtime');
  approvals.settleShadowRuntimeApproval(session.id, {
    status: 'resolved', decision: 'provider_prompt_cleared',
    decidedBy: 'provider-reconcile', source: 'shadow-approver:recheck',
  });
  humanGeneration = 1;
  captureDecision(session.id, session, { type: 'approval-decision', decision: 'approved' });
  finishCheck({ handled: true, reasonCode: 'same_prompt' });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(broadcasts.some(payload => payload.type === 'approval-decision'), false);
  assert.deepEqual(settlements.map(({ approvalId, patch }) => [approvalId, patch.status, patch.decision]), [
    ['shadow:clear-human', 'resolved', 'provider_prompt_cleared'],
  ]);
});

test('identity gone stale (humanInputGeneration) between dispatch and resolution produces exactly one stale-result line, no observation, and no result line', async () => {
  const session = { id: 's-stale', cmd: 'claude', clients: [] };
  const sessions = new Map([[session.id, session]]);
  const logLines = [];
  let observationCalls = 0;
  let humanGen = 0;
  let resolveCheck;
  const deps = pmakeDeps.makeDeps({ sessions });
  deps.logger = { log: (...args) => logLines.push(args.join(' ')), warn() {}, error() {} };
  deps.approvalAgent = {
    ...deps.approvalAgent,
    humanInputGeneration: () => humanGen,
    classifyProviderInteraction: () => ({
      valid: true,
      context: { toolName: 'Bash', command: 'printf test' },
      interaction: { promptId: 'prompt-stale-identity' },
    }),
    handleApprovalCheck: () => new Promise(resolve => { resolveCheck = resolve; }),
  };
  deps.dbModule = {
    ...deps.dbModule,
    addApprovalObservation: async () => { observationCalls += 1; return 1; },
  };
  const approvals = S.createApprovals(deps);
  approvals.handleApprovalDetection(session.id, 'live approval frame', 'claude', 'recheck');
  await new Promise(resolve => setImmediate(resolve));
  humanGen = 1; // identity now stale — the token captured generation 0 at dispatch
  resolveCheck({ handled: false, reasonCode: 'prompt_not_stable' });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  const staleLine = logLines.find(l => l.includes('stale-result'));
  assert.ok(staleLine, `expected a stale-result line, got: ${JSON.stringify(logLines)}`);
  assert.match(staleLine, /stale-result session=s-stale phase=then reason=humanInputGeneration result=prompt_not_stable/);
  assert.equal(logLines.some(l => l.includes('handleApprovalCheck result:')), false);
  assert.equal(observationCalls, 0);
});

test('the normal result line matches session=<8-hex> handled=(true|false) reason=<code>', async () => {
  const sessionId = crypto.randomBytes(4).toString('hex');
  const session = { id: sessionId, cmd: 'claude', clients: [] };
  const sessions = new Map([[session.id, session]]);
  const logLines = [];
  const deps = pmakeDeps.makeDeps({ sessions });
  deps.logger = { log: (...args) => logLines.push(args.join(' ')), warn() {}, error() {} };
  deps.approvalAgent = {
    ...deps.approvalAgent,
    classifyProviderInteraction: () => ({
      valid: true,
      context: { toolName: 'Bash', command: 'printf test' },
      interaction: { promptId: 'prompt-result-line' },
    }),
    handleApprovalCheck: async () => ({ handled: true, reasonCode: 'same_prompt' }),
  };
  const approvals = S.createApprovals(deps);
  approvals.handleApprovalDetection(session.id, 'live approval frame', 'claude', 'recheck');
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  const resultLine = logLines.find(l => l.includes('handleApprovalCheck result:'));
  assert.ok(resultLine, `expected a result line, got: ${JSON.stringify(logLines)}`);
  assert.match(resultLine, /handleApprovalCheck result: session=[0-9a-f]{8} handled=(true|false) reason=/);
});

test('onAttempt fan-out records per-attempt diagnostics through recordSessionDiagnosticUncoalesced', async () => {
  const session = { id: 's-fanout', cmd: 'claude', clients: [] };
  const sessions = new Map([[session.id, session]]);
  const diagCalls = [];
  const deps = pmakeDeps.makeDeps({ sessions });
  deps.recordSessionDiagnosticUncoalesced = (sessionId, event, details) => diagCalls.push({ sessionId, event, details });
  deps.approvalAgent = {
    ...deps.approvalAgent,
    classifyProviderInteraction: () => ({
      valid: true,
      context: { toolName: 'Bash', command: 'printf test' },
      interaction: { promptId: 'prompt-fanout' },
    }),
    handleApprovalCheck: async (...args) => {
      const options = args[6];
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        options.onAttempt?.({
          attempt, evidenceCode: 'prompt_not_stable',
          diagnostic: { approvalScoped: false, viewportChanged: true },
        });
      }
      return { handled: false, reasonCode: 'prompt_not_stable' };
    },
  };
  const approvals = S.createApprovals(deps);
  approvals.handleApprovalDetection(session.id, 'live approval frame', 'claude', 'recheck');
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(diagCalls.length, 3);
  diagCalls.forEach((call, i) => {
    assert.equal(call.sessionId, session.id);
    assert.equal(call.event, 'approval-attempt');
    assert.deepEqual(call.details, {
      attempt: i + 1, evidenceCode: 'prompt_not_stable', approvalScoped: false, viewportChanged: true,
    });
  });
});

test('a rejected handleApprovalCheck with a stale identity still logs the error line', async () => {
  const session = { id: 's-reject', cmd: 'claude', clients: [] };
  const sessions = new Map([[session.id, session]]);
  const errorLines = [];
  let humanGen = 0;
  let rejectCheck;
  const deps = pmakeDeps.makeDeps({ sessions });
  deps.logger = { log() {}, warn() {}, error: (...args) => errorLines.push(args.join(' ')) };
  deps.approvalAgent = {
    ...deps.approvalAgent,
    humanInputGeneration: () => humanGen,
    classifyProviderInteraction: () => ({
      valid: true,
      context: { toolName: 'Bash', command: 'printf test' },
      interaction: { promptId: 'prompt-reject' },
    }),
    handleApprovalCheck: () => new Promise((_resolve, reject) => { rejectCheck = reject; }),
  };
  const approvals = S.createApprovals(deps);
  approvals.handleApprovalDetection(session.id, 'live approval frame', 'claude', 'recheck');
  await new Promise(resolve => setImmediate(resolve));
  humanGen = 1; // identity now stale before the rejection lands
  rejectCheck(new Error('boom, may contain widget text'));
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));

  const errorLine = errorLines.find(l => l.includes('[shadow-approver] Error:'));
  assert.ok(errorLine, `expected an error line, got: ${JSON.stringify(errorLines)}`);
  assert.match(errorLine, /^\[shadow-approver\] Error: session=s-reject name=Error$/);
});

test('a handleApprovalCheck promise that never settles hits the 60s deadline, clears reviewing, and does not latch the next detection', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sessionId = crypto.randomBytes(4).toString('hex');
  const session = { id: sessionId, cmd: 'claude', clients: [] };
  const sessions = new Map([[session.id, session]]);
  const logLines = [];
  const deps = pmakeDeps.makeDeps({ sessions });
  deps.logger = { log: (...args) => logLines.push(args.join(' ')), warn() {}, error() {} };
  deps.approvalAgent = {
    ...deps.approvalAgent,
    classifyProviderInteraction: () => ({
      valid: true,
      context: { toolName: 'Bash', command: 'printf test' },
      interaction: { promptId: 'prompt-timeout' },
    }),
    handleApprovalCheck: () => new Promise(() => {}), // never settles — the stalled-provider condition
  };
  const approvals = S.createApprovals(deps);
  approvals.handleApprovalDetection(session.id, 'live approval frame', 'claude', 'recheck');
  await Promise.resolve();
  assert.equal(approvals.isBufferReviewing(session.id), true);

  t.mock.timers.tick(60_000);
  for (let i = 0; i < 20; i += 1) await Promise.resolve(); // flush the deadline's chained microtasks

  const resultLine = logLines.find(l => l.includes('handleApprovalCheck result:'));
  assert.ok(resultLine, `expected a result line, got: ${JSON.stringify(logLines)}`);
  assert.match(resultLine, /reason=check_timeout/);
  assert.equal(approvals.isBufferReviewing(session.id), false);

  logLines.length = 0;
  approvals.handleApprovalDetection(session.id, 'live approval frame', 'claude', 'recheck-2');
  assert.equal(logLines.some(l => l.includes('already_reviewing')), false, 'the next detection must not be latched by the timed-out check');
});

test('the timeout result line names the hanging await via the phase trace', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sessionId = crypto.randomBytes(4).toString('hex');
  const session = { id: sessionId, cmd: 'claude', clients: [] };
  const sessions = new Map([[session.id, session]]);
  const logLines = [];
  const deps = pmakeDeps.makeDeps({ sessions });
  deps.logger = { log: (...args) => logLines.push(args.join(' ')), warn() {}, error() {} };
  deps.approvalAgent = {
    ...deps.approvalAgent,
    classifyProviderInteraction: () => ({
      valid: true,
      context: { toolName: 'Bash', command: 'printf test' },
      interaction: { promptId: 'prompt-phase' },
    }),
    handleApprovalCheck: (...args) => {
      const options = args[6];
      options.trace?.('deny_lane');
      return new Promise(() => {}); // hangs after naming its phase
    },
  };
  const approvals = S.createApprovals(deps);
  approvals.handleApprovalDetection(session.id, 'live approval frame', 'claude', 'recheck');
  await Promise.resolve();
  t.mock.timers.tick(60_000);
  for (let i = 0; i < 20; i += 1) await Promise.resolve();

  const resultLine = logLines.find(l => l.includes('handleApprovalCheck result:'));
  assert.ok(resultLine, `expected a result line, got: ${JSON.stringify(logLines)}`);
  assert.match(resultLine, /reason=check_timeout/);
  assert.match(resultLine, /phase=deny_lane/);
});

test('a real result that arrives AFTER the deadline already timed out is logged only as a stale-result line, never a second result line', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sessionId = crypto.randomBytes(4).toString('hex');
  const session = { id: sessionId, cmd: 'claude', clients: [] };
  const sessions = new Map([[session.id, session]]);
  const logLines = [];
  const resolvers = [];
  let idCount = 0;
  const deps = pmakeDeps.makeDeps({ sessions });
  deps.logger = { log: (...args) => logLines.push(args.join(' ')), warn() {}, error() {} };
  deps.approvalAgent = {
    ...deps.approvalAgent,
    // A DIFFERENT fingerprint on the second detection is deliberate: the shadow
    // episode registry (lib/shadow-approval-episode-registry.js `begin()`) reuses
    // the SAME unsettled episode object for a repeat of the SAME fingerprint, so
    // only a genuinely new prompt supersedes buf.runtimeApproval — exactly the
    // "episode will differ" mechanism rejectIfStale relies on.
    classifyProviderInteraction: (text) => ({
      valid: true,
      context: { toolName: 'Bash', command: 'printf test' },
      interaction: { promptId: text.includes('new prompt') ? 'prompt-late-2' : 'prompt-late' },
    }),
    handleApprovalCheck: () => new Promise(resolve => { resolvers.push(resolve); }),
  };
  deps.runtimeApprovals = {
    ...deps.runtimeApprovals,
    nextShadowRuntimeApprovalId: () => `shadow:late:${++idCount}`,
  };
  const approvals = S.createApprovals(deps);
  approvals.handleApprovalDetection(session.id, 'live approval frame', 'claude', 'recheck');
  await Promise.resolve();

  t.mock.timers.tick(60_000);
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  assert.ok(logLines.find(l => l.includes('handleApprovalCheck result:') && l.includes('check_timeout')));

  // The buffer's reviewing flag is now clear — a NEW detection with a DIFFERENT
  // prompt fingerprint reassigns buf.runtimeApproval, which is exactly what
  // makes the OLD promise's eventual real resolution fail identity:
  // reason=runtimeApproval.
  logLines.length = 0;
  approvals.handleApprovalDetection(session.id, 'new prompt frame', 'claude', 'recheck-2');
  await Promise.resolve();

  assert.equal(resolvers.length, 2, 'the second detection must dispatch its own new handleApprovalCheck call');
  resolvers[0]({ handled: true, reasonCode: 'same_prompt' }); // the FIRST (timed-out) call resolving late
  for (let i = 0; i < 20; i += 1) await Promise.resolve();

  assert.equal(logLines.filter(l => l.includes('handleApprovalCheck result:')).length, 0,
    'the late real result must never produce its own result line once the deadline already resolved this chain');
  const lateLines = logLines.filter(l => l.includes('late-result'));
  assert.equal(lateLines.length, 1, `expected exactly one late-result line, got: ${JSON.stringify(logLines)}`);
  assert.match(lateLines[0], /late-result session=[0-9a-f]{8} reason=same_prompt handled=true stale=runtimeApproval/);
});

test('the stuck-permission detector asks the background LLM as task permission-wait-detect', async () => {
  const sessions = new Map([['sess-ai-1', { type: 'claude', _providerId: 'claude' }]]);
  const calls = [];
  const approvals = S.createApprovals(pmakeDeps.makeDeps({
    sessions,
    loadScrollbackTail: () => 'Do you want to proceed?\n1. Yes\n2. No',
    approvalAgent: { ...pmakeDeps.makeDeps().approvalAgent, isLiveApprovalPrompt: () => true },
    generateSessionSummaryWithMemdaProvider: async (args) => { calls.push(args); return { text: '{"waitingForPermission": false}' }; },
  }));
  await approvals.aiRescueStuckPermissionWaits();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].task, 'permission-wait-detect');
});

// --- An UNRECOGNIZED approval prompt must be loud ----------------
// The rescue path's provider-admission step returns early when the registered provider
// refuses the screen. The only drift call sat on the LATER choice branch —
// unreachable once that same rejection returned — so a refusing provider would strand the
// session with no signal at all. These tests pin the alarm to
// the rejection itself.

// A live approval menu whose option labels carry approval verbs, but which no provider
// recognizes (detectProvider is stubbed to null below).
S.UNRECOGNIZED_APPROVAL_SCREEN = [
  'Field 1/1',
  'Allow Some New Thing to run tool "do_thing"?',
  '',
  '› 1. Allow                    Run the tool and continue',
  '  2. Allow for this session   Run the tool and remember this choice for this session',
  '  3. Always allow             Run the tool and remember this choice for future tool calls',
  '  4. Cancel                   Cancel this tool call',
  'enter to submit | esc to cancel',
].join('\n');

test('a provider_unknown rejection records exactly one unrecognized-approval-prompt drift', () => {
  const { session, diagnostics, approvals } = pmakeDeps.driftHarness('provider_unknown');
  approvals.handleApprovalRescueMiss(session.id, {
    rawText: S.UNRECOGNIZED_APPROVAL_SCREEN, providerId: 'codex',
  }, 'rescue');

  const drifts = pmakeDeps.driftDiagnostics(diagnostics);
  assert.equal(drifts.length, 1, `expected exactly one drift diagnostic, got ${JSON.stringify(diagnostics)}`);
  assert.equal(drifts[0].sessionId, session.id);
  assert.equal(drifts[0].details.source, 'auto-approval-drift');
  assert.ok(drifts[0].details.tail.includes('run tool "do_thing"'),
    `drift tail must carry the captured screen, got: ${JSON.stringify(drifts[0].details.tail)}`);
});

test('a provider rejection that ISN\'T provider_unknown records no drift', () => {
  for (const reasonCode of ['provider_composer', 'provider_busy']) {
    const { session, diagnostics, approvals } = pmakeDeps.driftHarness(reasonCode);
    approvals.handleApprovalRescueMiss(session.id, {
      rawText: S.UNRECOGNIZED_APPROVAL_SCREEN, providerId: 'codex',
    }, 'rescue');
    assert.deepEqual(pmakeDeps.driftDiagnostics(diagnostics), [],
      `${reasonCode} is a known-screen rejection, not drift: ${JSON.stringify(diagnostics)}`);
  }
});

test('two rescues of the same parked prompt within 60 s record the drift once', () => {
  const { session, diagnostics, approvals } = pmakeDeps.driftHarness('provider_unknown');
  const msg = { rawText: S.UNRECOGNIZED_APPROVAL_SCREEN, providerId: 'codex' };
  approvals.handleApprovalRescueMiss(session.id, msg, 'rescue');
  approvals.handleApprovalRescueMiss(session.id, msg, 'rescue');
  assert.equal(pmakeDeps.driftDiagnostics(diagnostics).length, 1,
    `the fingerprint dedupe must collapse re-polls, got ${JSON.stringify(diagnostics)}`);
});
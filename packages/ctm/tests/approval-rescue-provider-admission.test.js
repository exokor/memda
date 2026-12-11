'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  validateProviderInteraction,
  issueApprovalWriteLease,
  validateApprovalWriteLease,
  consumeApprovalWriteLease,
  executeApprovalWrite,
  inputDigest,
} = require('../lib/approval-admission');
const { getProvider } = require('../providers');
const { dispatchApprovalRescue } = require('../lib/approval-rescue-dispatch');
const { resolveApprovalSessionProvider } = require('../lib/approval-session-provider');
const approvalAgent = require('../approval-agent');
const { createFakeApprovalClock } = require('./helpers/fake-approval-clock');
// The scheduler's delivery budget runs on a fake
// now/sleep pair (sleep advances the fake now), so no case waits on real time.
// Leases these cases hand to sendApprovalKeystroke are issued on this SAME clock: the agent
// validates on the scheduler's clock, so a lease stamped with the real Date.now() reads as
// expired (nowMs < issuedAtMs) once real time outruns the fake sleeps -- i.e. under load.
const approvalClock = createFakeApprovalClock();
require('../lib/pty-approval-scheduler')._setApprovalClock(approvalClock);

// approval-agent.js
// no longer writes session.ptyProcess.write directly -- it routes through an injected
// lifecycle PTY writer (server.js wires the real _writeLifecyclePty in production).
// Wire the SAME passthrough shape here so these tests' fake ptyProcess.write mocks still
// observe the byte, exactly like the old direct write did.
approvalAgent.setLifecyclePtyWriter((session, data) => { if (session && session.ptyProcess && typeof session.ptyProcess.write === 'function') session.ptyProcess.write(data); });
const { createApprovalAdmissionEvent } = require('../lib/approval-admission-telemetry');
const { waitFor } = require('../../../tools/wait-for');
test.after(() => { require('../lib/pty-approval-scheduler')._setApprovalClock(null); });

const IDLE_CODEX = [
  'Fresh npm run test:changed result...',
  '',
  '› Run /review on my current changes',
  '',
  'gpt-5.6-sol medium · ~/repo',
].join('\n');

const CODEX_APPROVAL = [
  'Would you like to run the following command?',
  'Reason: Inspect the local repository.',
  '$ git status',
  '› 1. Yes, proceed (y)',
  '  2. No, and tell Codex what to do differently (esc)',
  'Press enter to confirm or esc to cancel',
].join('\n');

const CURSOR_APPROVAL = [
  'Run this command?',
  'Not in allowlist: git status',
  '→ Run (once) (y)',
  '  Add Shell(git status) to allowlist? (tab)',
  '  Auto-run everything (shift+tab)',
  '  Skip (esc or n)',
].join('\n');

const CLAUDE_APPROVAL = [
  '⏺ Bash command',
  '  git status',
  'Do you want to proceed?',
  '❯ 1. Yes',
  '  2. No',
  'Esc to cancel',
].join('\n');

const CODEX_MCP_APPROVAL = [
  'Calling memda.memda_memory_status({})',
  'Allow the memda MCP server to run tool "memda_memory_status"?',
  '1. Allow',
  '2. Allow for this session',
  '3. Always allow',
  '4. Cancel',
].join('\n');

const CURSOR_LEGACY_APPROVAL = [
  'Agent wants to write to /tmp/foo.txt',
  'Do you want to proceed?',
  '1. Yes',
  '2. No',
].join('\n');

// Codex connector (codex_apps) approval — see providers/codex-mcp-extract.js.
// Codex renders `Allow {actor} to run tool "{tool}"?` where the actor is the
// connector's display name ("Google Drive") and the echo line carries no
// "({...})" suffix. Today this prompt classifies as provider_unknown and is
// never auto-reviewed.
const CODEX_CONNECTOR_APPROVAL = [
  '• Calling codex_apps.google_drive.update_file',
  '  └ Show details',
  '',
  'Field 1/1',
  'Allow Google Drive to run tool "google_drive.update_file"?',
  '',
  'fileId: abc',
  'name: Sampledoc',
  '',
  '› 1. Allow                    Run the tool and continue',
  '  2. Allow for this session   Run the tool and remember this choice for this session',
  '  3. Always allow             Run the tool and remember this choice for future tool calls',
  '  4. Cancel                   Cancel this tool call',
  'enter to submit | esc to cancel',
].join('\n');

test('the Codex adapter admits the codex_apps connector approval prompt', () => {
  const classified = approvalAgent.classifyProviderInteraction(CODEX_CONNECTOR_APPROVAL, 'codex');
  assert.equal(classified.valid, true);
  assert.equal(classified.interaction.kind, 'approval');
  assert.equal(classified.interaction.confidence, 'exact');
  assert.equal(classified.interaction.providerId, 'codex');
  assert.match(classified.interaction.approval.displayLabel, /^codex_apps\.google_drive\.update_file\(\{\}\)$/);
  const once = classified.interaction.approval.options.find(option => option.scope === 'once');
  assert.deepEqual(once.input, { bytes: [0x31, 0x0d], requiresEnter: true });
});

test('exact Codex adapter rejects the idle composer suggestion', () => {
  const interaction = getProvider('codex').classifyInteraction(IDLE_CODEX, { observedAtMs: 100 });
  assert.equal(interaction.providerId, 'codex');
  assert.equal(interaction.kind, 'composer');
  assert.equal(interaction.approval, null);
  assert.equal(validateProviderInteraction(interaction).valid, true);
});

test('provider artifacts own exact one-time input mappings', () => {
  const matrix = [
    ['codex', CODEX_APPROVAL, [0x79], false],
    ['cursor', CURSOR_APPROVAL, [0x79], false],
    ['claude-code', CLAUDE_APPROVAL, [0x31, 0x0d], true],
  ];

  for (const [providerId, viewport, bytes, requiresEnter] of matrix) {
    const provider = getProvider(providerId);
    const interaction = provider.classifyInteraction(viewport, { observedAtMs: 100 });
    assert.equal(interaction.kind, 'approval', providerId);
    assert.equal(interaction.confidence, 'exact', providerId);
    assert.match(interaction.promptId, /^[a-f0-9]{32}$/, providerId);
    assert.match(interaction.frameId, /^[a-f0-9]{32}$/, providerId);
    assert.equal(validateProviderInteraction(interaction).valid, true, providerId);
    assert.deepEqual(interaction.approval.options[0].input.bytes, bytes, providerId);
    assert.equal(interaction.approval.options[0].input.requiresEnter, requiresEnter, providerId);
    assert.equal(interaction.approval.options[0].scope, 'once', providerId);
    assert.deepEqual(Reflect.ownKeys(interaction).sort(), [
      'approval', 'confidence', 'evidenceCodes', 'frameId', 'kind',
      'observedAtMs', 'promptId', 'providerId', 'schemaVersion',
    ].sort(), `${providerId} artifact has no hidden parser context`);
  }
});

test('provider artifact validation rejects undeclared fields at every write-authority layer', () => {
  const interaction = getProvider('codex').classifyInteraction(CODEX_APPROVAL, { observedAtMs: 100 });
  const hiddenField = { ...interaction };
  Object.defineProperty(hiddenField, 'rawViewport', {
    configurable: true,
    value: 'must not cross the authority seam',
  });
  const symbolField = { ...interaction };
  symbolField[Symbol('rawViewport')] = 'must not cross the authority seam';
  const copies = [
    { ...interaction, rawViewport: 'must not cross the authority seam' },
    hiddenField,
    symbolField,
    { ...interaction, approval: { ...interaction.approval, arbitraryKey: '1' } },
    {
      ...interaction,
      approval: {
        ...interaction.approval,
        options: interaction.approval.options.map((option, index) => (
          index === 0 ? { ...option, key: '1' } : option
        )),
      },
    },
    {
      ...interaction,
      approval: {
        ...interaction.approval,
        options: interaction.approval.options.map((option, index) => (
          index === 0 ? { ...option, input: { ...option.input, text: '1' } } : option
        )),
      },
    },
    { ...interaction, evidenceCodes: ['provider_detected', 'invented_evidence'] },
    {
      ...interaction,
      approval: { ...interaction.approval, transitionContract: 'cursor:approval_v1' },
    },
  ];

  for (const candidate of copies) {
    assert.equal(validateProviderInteraction(candidate).valid, false);
  }
});

test('provider-issued approval artifacts are deeply immutable', () => {
  const interaction = getProvider('codex').classifyInteraction(CODEX_APPROVAL, { observedAtMs: 100 });
  assert.equal(Object.isFrozen(interaction), true);
  assert.equal(Object.isFrozen(interaction.evidenceCodes), true);
  assert.equal(Object.isFrozen(interaction.approval), true);
  assert.equal(Object.isFrozen(interaction.approval.options), true);
  assert.equal(Object.isFrozen(interaction.approval.options[0]), true);
  assert.equal(Object.isFrozen(interaction.approval.options[0].input), true);
  assert.equal(Object.isFrozen(interaction.approval.options[0].input.bytes), true);
});

test('provider artifacts declare denial bytes instead of relying on a generic key', () => {
  const matrix = [
    ['codex', CODEX_APPROVAL, [0x1b], false],
    ['cursor', CURSOR_APPROVAL, [0x6e], false],
    ['claude-code', CLAUDE_APPROVAL, [0x32, 0x0d], true],
  ];

  for (const [providerId, viewport, bytes, requiresEnter] of matrix) {
    const interaction = getProvider(providerId).classifyInteraction(viewport, { observedAtMs: 100 });
    const deny = interaction.approval.options.find(option => option.scope === 'deny');
    assert.ok(deny, `${providerId} must declare its denial option`);
    assert.deepEqual(deny.input.bytes, bytes, providerId);
    assert.equal(deny.input.requiresEnter, requiresEnter, providerId);
  }
});

test('the authoritative Codex adapter owns the delegated MCP menu and its Enter-confirmed bytes', () => {
  const interaction = getProvider('codex').classifyInteraction(CODEX_MCP_APPROVAL, { observedAtMs: 100 });
  assert.equal(interaction.providerId, 'codex');
  assert.equal(interaction.kind, 'approval');
  assert.deepEqual(interaction.approval.options[0].input, {
    bytes: [0x31, 0x0d],
    requiresEnter: true,
  });
  const deny = interaction.approval.options.find(option => option.scope === 'deny');
  assert.deepEqual(deny.input, { bytes: [0x34, 0x0d], requiresEnter: true });
});

test('legacy Cursor menus fail closed for denial when the adapter cannot prove confirmation semantics', () => {
  const interaction = getProvider('cursor').classifyInteraction(CURSOR_LEGACY_APPROVAL, { observedAtMs: 100 });
  assert.equal(interaction.kind, 'approval');
  assert.equal(interaction.approval.options.some(option => option.scope === 'deny'), false);
});

test('write leases are exact, short-lived, generation-bound, and one-shot', () => {
  const interaction = getProvider('codex').classifyInteraction(CODEX_APPROVAL, { observedAtMs: 100 });
  const lease = issueApprovalWriteLease({
    sessionId: 'session-a',
    interaction,
    optionIndex: 0,
    humanInputGeneration: 7,
    nowMs: 100,
    ttlMs: 1500,
  });

  assert.equal(validateApprovalWriteLease({
    lease,
    sessionId: 'session-a',
    interaction,
    optionIndex: 0,
    humanInputGeneration: 7,
    nowMs: 200,
  }).valid, true);
  assert.equal(validateApprovalWriteLease({
    lease,
    sessionId: 'session-a',
    interaction,
    optionIndex: 0,
    humanInputGeneration: 8,
    nowMs: 200,
  }).reasonCode, 'user_generation_changed');
  assert.equal(validateApprovalWriteLease({
    lease,
    sessionId: 'session-a',
    interaction,
    optionIndex: 0,
    humanInputGeneration: 7,
    nowMs: 2000,
  }).reasonCode, 'lease_expired');

  assert.equal(consumeApprovalWriteLease({
    lease,
    sessionId: 'session-a',
    interaction,
    optionIndex: 0,
    humanInputGeneration: 7,
    nowMs: 200,
  }).valid, true);
  assert.equal(consumeApprovalWriteLease({
    lease,
    sessionId: 'session-a',
    interaction,
    optionIndex: 0,
    humanInputGeneration: 7,
    nowMs: 201,
  }).reasonCode, 'lease_consumed');
});

test('a schema-valid clone cannot mint a lease without provider-adapter provenance', () => {
  const issued = getProvider('codex').classifyInteraction(CODEX_APPROVAL, { observedAtMs: 100 });
  const forged = {
    ...issued,
    evidenceCodes: [...issued.evidenceCodes],
    approval: {
      ...issued.approval,
      options: issued.approval.options.map((option) => ({
        ...option,
        input: { ...option.input, bytes: [...option.input.bytes] },
      })),
    },
  };
  assert.equal(validateProviderInteraction(forged).valid, true, 'shape validation remains pure');
  assert.throws(() => issueApprovalWriteLease({
    sessionId: 'forged-session',
    interaction: forged,
    optionIndex: 0,
    humanInputGeneration: 0,
    nowMs: 100,
  }), /provider_artifact_unissued/);
});

test('a schema-valid lease clone is not an issued write capability', async () => {
  const interaction = getProvider('codex').classifyInteraction(CODEX_APPROVAL, { observedAtMs: 100 });
  const lease = issueApprovalWriteLease({
    sessionId: 'lease-clone', interaction, optionIndex: 0, humanInputGeneration: 0, nowMs: 100,
  });
  const clone = { ...lease };
  const writes = [];
  const result = await executeApprovalWrite({
    lease: clone,
    sessionId: 'lease-clone',
    interaction,
    optionIndex: 0,
    humanInputGeneration: 0,
    nowMs: 200,
    write(data) { writes.push(data); },
  });
  assert.equal(result.reasonCode, 'lease_unissued');
  assert.deepEqual(writes, []);
});

test('an issued lease cannot be retargeted to another provider-declared option', async () => {
  const interaction = getProvider('codex').classifyInteraction(CODEX_APPROVAL, { observedAtMs: 100 });
  const lease = issueApprovalWriteLease({
    sessionId: 'lease-tamper', interaction, optionIndex: 0, humanInputGeneration: 0, nowMs: 100,
  });
  const denyIndex = interaction.approval.options.findIndex(option => option.scope === 'deny');
  lease.optionIndex = denyIndex;
  lease.inputDigest = inputDigest(interaction.approval.options[denyIndex]);
  const writes = [];

  const result = await executeApprovalWrite({
    lease,
    sessionId: 'lease-tamper',
    interaction,
    optionIndex: denyIndex,
    humanInputGeneration: 0,
    nowMs: 200,
    write(data) { writes.push(data); },
  });

  assert.equal(result.reasonCode, 'lease_tampered');
  assert.deepEqual(writes, []);
});

test('the executor writes provider-owned bytes once and rejects missing or reused leases', async () => {
  const interaction = getProvider('claude-code').classifyInteraction(CLAUDE_APPROVAL, { observedAtMs: 100 });
  const writes = [];
  const write = (data) => writes.push(data);

  assert.equal((await executeApprovalWrite({
    sessionId: 'session-b',
    interaction,
    optionIndex: 0,
    humanInputGeneration: 0,
    nowMs: 200,
    write,
  })).reasonCode, 'lease_invalid');
  assert.deepEqual(writes, []);

  const lease = issueApprovalWriteLease({
    sessionId: 'session-b', interaction, optionIndex: 0, humanInputGeneration: 0, nowMs: 100,
  });
  assert.equal((await executeApprovalWrite({
    lease,
    sessionId: 'session-b',
    interaction,
    optionIndex: 0,
    humanInputGeneration: 0,
    nowMs: 200,
    write,
  })).status, 'executed');
  assert.deepEqual(writes, ['1\r']);

  assert.equal((await executeApprovalWrite({
    lease,
    sessionId: 'session-b',
    interaction,
    optionIndex: 0,
    humanInputGeneration: 0,
    nowMs: 201,
    write,
  })).reasonCode, 'lease_consumed');
  assert.deepEqual(writes, ['1\r']);
});

test('a missing writer does not consume an otherwise valid lease', async () => {
  const interaction = getProvider('codex').classifyInteraction(CODEX_APPROVAL, { observedAtMs: 100 });
  const lease = issueApprovalWriteLease({
    sessionId: 'session-writer', interaction, optionIndex: 0, humanInputGeneration: 0, nowMs: 100,
  });
  assert.equal((await executeApprovalWrite({
    lease, sessionId: 'session-writer', interaction, optionIndex: 0, humanInputGeneration: 0, nowMs: 200,
  })).reasonCode, 'writer_unavailable');
  assert.equal(lease.consumed, false);
});

test('a throwing writer consumes the lease because terminal state is unknowable', async () => {
  const interaction = getProvider('codex').classifyInteraction(CODEX_APPROVAL, { observedAtMs: 100 });
  const lease = issueApprovalWriteLease({
    sessionId: 'session-throw', interaction, optionIndex: 0, humanInputGeneration: 0, nowMs: 100,
  });
  const first = await executeApprovalWrite({
    lease, sessionId: 'session-throw', interaction, optionIndex: 0,
    humanInputGeneration: 0, nowMs: 200, write() { throw new Error('partial write'); },
  });
  assert.equal(first.reasonCode, 'writer_failed');
  assert.equal(lease.consumed, true);
  const second = await executeApprovalWrite({
    lease, sessionId: 'session-throw', interaction, optionIndex: 0,
    humanInputGeneration: 0, nowMs: 201, write() {},
  });
  assert.equal(second.reasonCode, 'lease_consumed');
});

test('the executor serializes writes per session and consumes each lease exactly once', async () => {
  const interaction = getProvider('codex').classifyInteraction(CODEX_APPROVAL, { observedAtMs: 100 });
  const leases = [1, 2].map(() => issueApprovalWriteLease({
    sessionId: 'session-mutex', interaction, optionIndex: 0, humanInputGeneration: 0, nowMs: 100,
  }));
  const events = [];
  let releaseFirst;
  const first = executeApprovalWrite({
    lease: leases[0], sessionId: 'session-mutex', interaction, optionIndex: 0,
    humanInputGeneration: 0, nowMs: 200,
    write() {
      events.push('first');
      return new Promise(resolve => { releaseFirst = resolve; });
    },
  });
  const second = executeApprovalWrite({
    lease: leases[1], sessionId: 'session-mutex', interaction, optionIndex: 0,
    humanInputGeneration: 0, nowMs: 200, write() { events.push('second'); },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ['first']);
  releaseFirst();
  await Promise.all([first, second]);
  assert.deepEqual(events, ['first', 'second']);
});

test('outer rescue dispatch rejects an idle Codex composer before model review or PTY write', async () => {
  let writes = '';
  let modelCalls = 0;
  const result = await dispatchApprovalRescue({
    sessionId: 'outer-idle',
    session: { id: 'outer-idle', ptyProcess: { write(data) { writes += data; } } },
    rawText: IDLE_CODEX,
    providerId: 'codex',
    broadcastFn() {},
    options: {
      callModel: async () => {
        modelCalls += 1;
        return JSON.stringify({ safeToTry: true, approvalKey: '1' });
      },
    },
  });
  assert.equal(result.handled, false);
  assert.equal(result.reason, 'provider-not-approved');
  assert.equal(result.interactionKind, 'composer');
  assert.equal(modelCalls, 0);
  assert.equal(writes, '');
});

test('10,000 idle Codex rescue classifications produce zero executable artifacts or writes', async () => {
  let writes = 0;
  const provider = getProvider('codex');
  for (let index = 0; index < 10_000; index += 1) {
    const interaction = provider.classifyInteraction(IDLE_CODEX, { observedAtMs: index });
    assert.equal(interaction.kind, 'composer');
    assert.equal(interaction.approval, null);
  }
  const session = { id: 'idle-10k', ptyProcess: { write() { writes += 1; } } };
  const result = await dispatchApprovalRescue({
    sessionId: session.id, session, rawText: IDLE_CODEX, providerId: 'codex', broadcastFn() {},
  });
  assert.equal(result.handled, false);
  assert.equal(writes, 0);
});

test('the execution path emits only the bounded admission event projection', async () => {
  const events = [];
  approvalAgent.setApprovalAdmissionRecorder(event => events.push(event));
  try {
    const result = await approvalAgent.executeApprovedProviderInteraction({
      sessionId: 'telemetry-session',
      session: { id: 'telemetry-session', ptyProcess: { write() { throw new Error('must not write'); } } },
      cleanText: IDLE_CODEX,
      providerId: 'codex',
      source: 'rescue_scan',
    });
    assert.equal(result.verified, false);
    assert.equal(events.length, 1);
    assert.deepEqual(events[0], createApprovalAdmissionEvent({
      event: 'classified', providerId: 'codex', interactionKind: 'composer',
      reasonCode: 'provider_composer', promptId: result.interaction.promptId,
      frameChanged: false, userActive: false, source: 'rescue_scan', outcome: 'rejected', latencyMs: 0,
    }));
  } finally {
    approvalAgent.setApprovalAdmissionRecorder(null);
  }
});

test('provider verification does not treat generic output growth as success', () => {
  const provider = getProvider('codex');
  const before = provider.classifyInteraction(CODEX_APPROVAL, { observedAtMs: 100 });
  const after = provider.classifyInteraction(CODEX_APPROVAL, { observedAtMs: 200 });
  assert.deepEqual(provider.verifyTransition(before, after, before, before.approval.options[0]), {
    status: 'still_waiting',
    evidenceCode: 'same_prompt_visible',
  });
});

test('provider verification treats a distinct next approval as resolution of the admitted prompt', () => {
  const provider = getProvider('codex');
  const before = provider.classifyInteraction(CODEX_APPROVAL, { observedAtMs: 100 });
  const nextViewport = CODEX_APPROVAL
    .replace('Inspect the local repository.', 'Run the project tests.')
    .replace('git status', 'npm test');
  const after = provider.classifyInteraction(nextViewport, { observedAtMs: 200 });
  assert.equal(before.kind, 'approval');
  assert.equal(after.kind, 'approval');
  assert.notEqual(after.promptId, before.promptId);
  assert.deepEqual(provider.verifyTransition(before, after, before, before.approval.options[0]), {
    status: 'resolved',
    evidenceCode: 'provider_next_approval',
  });
});

test('one failed (sent-but-unverified) provider transition opens the breaker — the same prompt is refused again without new human input', async () => {
  const sessionId = `failed-transition-${Date.now()}`;
  const writes = [];
  const session = {
    id: sessionId,
    _outputBytesCounter: 0,
    ptyProcess: { write(data) { writes.push(data); } },
  };
  const execute = () => approvalAgent.executeApprovedProviderInteraction({
    sessionId,
    session,
    cleanText: CODEX_APPROVAL,
    providerId: 'codex',
    broadcastFn() {},
    decisionPayload: {
      type: 'approval-decision', sessionId, decision: 'approved',
      decidedBy: 'test', label: 'git status', reasoning: 'test', riskLevel: 'low',
    },
    source: 'fast_path',
    snapshotProvider: async () => CODEX_APPROVAL,
    verifySnapshotProvider: async () => CODEX_APPROVAL,
    verifyDelayMs: 1,
    scheduleTimeoutMs: 1000,
  });

  approvalAgent.setApprovalExecutionSettingReader(() => true);
  try {
    const first = await execute();
    const second = await execute();

    assert.equal(first.sent, true);
    assert.equal(first.verified, false);
    assert.equal(first.status, 'still_waiting');
    assert.equal(second.sent, false);
    // The latch's 'repeat_failed_prompt' is gone — the breaker (opened by the
    // first sent-but-unverified delivery) refuses the second attempt. Since
    // the refusal is spent INSIDE the
    // scheduler's first sample, so it surfaces as the terminal transition's
    // evidence (`breaker_open`), the episode stays not_sent/unavailable, and
    // the mirror is never consulted.
    assert.equal(second.transition?.evidenceCode, 'breaker_open');
    assert.equal(second.status, 'unavailable');
    assert.equal(second.consulted, false);
    assert.equal(second.episode?.delivery?.state, 'not_sent');
    assert.deepEqual(writes, ['y']);
  } finally {
    approvalAgent.setApprovalExecutionSettingReader(null);
  }
});

test('concurrent approval sources revalidate and write under one session critical section', async () => {
  const sessionId = `approval-race-${Date.now()}`;
  const writes = [];
  const session = {
    id: sessionId,
    _outputBytesCounter: 0,
    ptyProcess: { write(data) { writes.push(data); } },
  };
  // The 20 ms latency this stub used to add was not load-bearing. The second source is
  // serialized by the broker's own episode (lib/pty-approval-scheduler.js:386 `receipt.joined` ->
  // 'skipped-stale'), so the interleaving is fixed by the episode's lifetime -- opened by the
  // leader and held across its stability gap -- never by a wall-clock window inside the fixture.
  const snapshotProvider = async () => (writes.length ? IDLE_CODEX : CODEX_APPROVAL);
  const execute = () => approvalAgent.executeApprovedProviderInteraction({
    sessionId,
    session,
    cleanText: CODEX_APPROVAL,
    providerId: 'codex',
    broadcastFn() {},
    source: 'human_pending',
    snapshotProvider,
    verifySnapshotProvider: snapshotProvider,
    verifyDelayMs: 1,
    scheduleTimeoutMs: 2000,
  });

  approvalAgent.setApprovalExecutionSettingReader(() => true);
  try {
    const results = await Promise.all([execute(), execute()]);
    assert.deepEqual(writes, ['y']);
    assert.equal(results.filter(result => result.sent === true).length, 1);
    assert.equal(results.filter(result => result.status === 'skipped-stale').length, 1);
  } finally {
    approvalAgent.setApprovalExecutionSettingReader(null);
  }
});

test('a timed-out rescue cannot write after delayed provider revalidation completes', async () => {
  const sessionId = `approval-timeout-${Date.now()}`;
  const writes = [];
  const session = {
    id: sessionId,
    _outputBytesCounter: 0,
    ptyProcess: { write(data) { writes.push(data); } },
  };
  // "delayed revalidation" is an event the test controls, not a 50 ms window -- the snapshot
  // stub blocks until the test releases it. The scheduler's own deadline then decides the outcome:
  // its clamped stability-gap sleep always reaches deadlineAtMs, so the rescue times out with the
  // provider answer still (or just) in flight.
  let releaseSnapshot;
  const snapshotReleased = new Promise((resolve) => { releaseSnapshot = resolve; });
  let snapshotCalls = 0;
  const delayedSnapshot = async () => {
    snapshotCalls += 1;
    await snapshotReleased;
    return CODEX_APPROVAL;
  };

  approvalAgent.setApprovalExecutionSettingReader(() => true);
  try {
    const pending = approvalAgent.executeApprovedProviderInteraction({
      sessionId,
      session,
      cleanText: CODEX_APPROVAL,
      providerId: 'codex',
      broadcastFn() {},
      source: 'rescue_scan',
      snapshotProvider: delayedSnapshot,
      verifySnapshotProvider: delayedSnapshot,
      verifyDelayMs: 1,
      scheduleTimeoutMs: 120,
    });
    await waitFor(() => snapshotCalls >= 1, {
      intervalMs: 10, label: 'rescue revalidation reached the provider',
    });
    releaseSnapshot();
    const result = await pending;
    assert.equal(result.status, 'timeout');

    // Barrier: the schedule is ONE async operation that has already settled, so its write path
    // is unreachable -- flush microtasks and one macrotask turn (no timer) and any continuation the
    // timeout path had queued would have run and appended here.
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(writes, []);
  } finally {
    approvalAgent.setApprovalExecutionSettingReader(null);
  }
});

test('approval admission is bound to the registered provider that owns the session', () => {
  const registered = new Set(['codex', 'claude-code', 'cursor']);
  const resolve = (authoritativeProviderId, observedProviderId) => resolveApprovalSessionProvider({
    authoritativeProviderId,
    observedProviderId,
    isRegistered: id => registered.has(id),
  });

  assert.deepEqual(resolve('codex', 'codex'), { ok: true, providerId: 'codex' });
  assert.deepEqual(resolve('codex', 'codex-mcp'), { ok: true, providerId: 'codex' });
  assert.equal(resolve('claude-code', 'cursor').reasonCode, 'cross_provider_match');
  assert.equal(resolve('shell', 'codex').reasonCode, 'session_provider_unknown');
  assert.equal(resolve('', 'codex').reasonCode, 'session_provider_unknown');
  assert.equal(resolve('opencode', 'opencode').reasonCode, 'session_provider_unregistered');
});

test('execution switches parse stored false values and remain independent for human Pending input', async () => {
  const interaction = getProvider('codex').classifyInteraction(CODEX_APPROVAL, { observedAtMs: 100 });
  const makeLease = () => issueApprovalWriteLease({
    sessionId: 'switch-session', interaction, optionIndex: 0,
    humanInputGeneration: 0, nowMs: approvalClock.now(),
  });
  const writes = [];
  const session = {
    id: 'switch-session',
    ptyProcess: { write(data) { writes.push(data); } },
  };
  approvalAgent.setApprovalExecutionSettingReader((key) => {
    if (key === 'approval_shadow_execution_enabled') return '0';
    return '1';
  });
  try {
    const disabled = await approvalAgent.sendApprovalKeystroke(session, {}, null, {
      interaction, lease: makeLease(), optionIndex: 0, sessionId: session.id,
      humanInputGeneration: 0, source: 'fast_path',
    });
    assert.equal(disabled.sent, false);
    assert.equal(disabled.refusedBeforeWrite, true);
    assert.deepEqual(writes, []);

    const humanPending = await approvalAgent.sendApprovalKeystroke(session, {}, null, {
      interaction, lease: makeLease(), optionIndex: 0, sessionId: session.id,
      humanInputGeneration: 0, source: 'human_pending',
    });
    assert.equal(humanPending.sent, true);
    assert.deepEqual(writes, ['y']);
  } finally {
    approvalAgent.setApprovalExecutionSettingReader(null);
  }
});

test('a rejected copied lease cannot start transition suppression or worker verification', async () => {
  const interaction = getProvider('codex').classifyInteraction(CODEX_APPROVAL, { observedAtMs: 100 });
  const issued = issueApprovalWriteLease({
    sessionId: 'copied-lease-session', interaction, optionIndex: 0,
    humanInputGeneration: 0, nowMs: approvalClock.now(),
  });
  const copiedLease = { ...issued };
  const writes = [];
  const workerMessages = [];
  const session = {
    id: 'copied-lease-session',
    ptyProcess: { write(data) { writes.push(data); } },
  };

  approvalAgent.setApprovalExecutionSettingReader(() => true);
  try {
    const result = await approvalAgent.sendApprovalKeystroke(session, {}, {
      postMessage(message) { workerMessages.push(message); },
    }, {
      interaction,
      lease: copiedLease,
      optionIndex: 0,
      sessionId: session.id,
      humanInputGeneration: 0,
      source: 'human_pending',
    });
    assert.equal(result.sent, false);
  } finally {
    approvalAgent.setApprovalExecutionSettingReader(null);
  }

  assert.deepEqual(writes, []);
  assert.deepEqual(workerMessages, []);
  assert.equal(session._approvalTransitionUntil, undefined);
});

test('approval admission telemetry is bounded and cannot retain viewport, command, bytes, or full identifiers', () => {
  const event = createApprovalAdmissionEvent({
    event: 'verified',
    providerId: 'codex',
    interactionKind: 'approval',
    reasonCode: 'verified_resolved',
    promptId: 'a'.repeat(32),
    frameChanged: true,
    userActive: false,
    source: 'rescue_scan',
    outcome: 'resolved',
    latencyMs: 321,
    rawText: 'SECRET VIEWPORT',
    command: 'curl private.example',
    bytes: [49, 13],
    sessionId: 'full-session-id',
  });
  assert.deepEqual(event, {
    schemaVersion: 1,
    event: 'verified',
    providerId: 'codex',
    interactionKind: 'approval',
    reasonCode: 'verified_resolved',
    promptIdPrefix: 'a'.repeat(12),
    frameChanged: true,
    userActive: false,
    source: 'rescue_scan',
    outcome: 'resolved',
    latencyBucket: '250_999ms',
  });
  assert.doesNotMatch(JSON.stringify(event), /SECRET|curl|private|full-session|bytes/);
  assert.equal(createApprovalAdmissionEvent({ ...event, source: 'model_invented' }), null);
});

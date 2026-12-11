'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getProvider } = require('../providers');
const { createRecoveredPromptRescueService } = require('../lib/recovered-prompt-rescue-service');

const PROMPT = [
  'Do you want to approve network access to "blocked-egress.example.invalid"?',
  '› 1. Yes, just this once (y)',
  '  2. Yes, and allow this host for this conversation (a)',
  '  3. Yes, and allow this host in the future (p)',
  '  4. No, and tell Codex what to do differently (esc)',
  'Press enter to confirm or esc to cancel or o to open thread',
].join('\n');

function fixture() {
  let nowMs = 1_000;
  const tuple = {
    sessionId: 'session-a',
    providerId: 'codex',
    resumeGeneration: 7,
    processGeneration: 3,
    activationEpoch: 12,
    outputGeneration: 41,
    recoveredFrameSeq: 1842,
    humanInputGeneration: 9,
  };
  const session = { id: tuple.sessionId };
  const projections = [];
  const service = createRecoveredPromptRescueService({
    now: () => nowMs,
    classifyProviderInteraction: (text, providerId) => (
      getProvider(providerId).classifyInteraction(text, { observedAtMs: nowMs })
    ),
    currentTuple: () => ({ ...tuple, nowMs }),
    publish: (_session, projection) => projections.push(projection),
  });
  return { service, session, tuple, projections, setNow: value => { nowMs = value; } };
}

test('provider-native live proof verifies a recovered candidate and publishes safe options', () => {
  const h = fixture();
  const interaction = getProvider('codex').classifyInteraction(PROMPT, { observedAtMs: 900 });
  h.service.rememberLiveProviderInteraction(h.session, { ...h.tuple, interaction });

  const projection = h.service.revalidateRecoveredCandidate(h.session, {
    providerId: 'codex',
    viewportText: PROMPT,
  });

  assert.equal(projection.state, 'VERIFIED_PENDING');
  assert.equal(projection.reasonCode, 'exact_live_match');
  assert.equal(projection.source, 'recovered_prompt_rescue');
  assert.match(projection.interactionId, /^[a-f0-9]{32}$/);
  assert.deepEqual(projection.options.map(option => ({
    optionId: option.optionId,
    labelCode: option.labelCode,
    shortcut: option.shortcut,
  })), [
    { optionId: 'once', labelCode: 'approve_once', shortcut: 'y' },
    { optionId: 'deny', labelCode: 'deny', shortcut: 'escape' },
    { optionId: 'conversation', labelCode: 'approve_conversation', shortcut: 'a' },
    { optionId: 'future', labelCode: 'approve_future', shortcut: 'p' },
  ]);
  assert.equal(JSON.stringify(projection).includes('blocked-egress'), false);
  assert.deepEqual(h.projections.map(item => item.state), ['REVALIDATING', 'VERIFIED_PENDING']);
});

test('missing live proof publishes an explicit locked projection with zero action authority', () => {
  const h = fixture();
  const projection = h.service.revalidateRecoveredCandidate(h.session, {
    providerId: 'codex',
    viewportText: PROMPT,
  });

  assert.equal(projection.state, 'LOCKED_UNVERIFIED');
  assert.equal(projection.reasonCode, 'provider_prompt_unverified');
  assert.equal(projection.interactionId, null);
  assert.match(projection.promptId, /^[a-f0-9]{32}$/);
  assert.equal(projection.promptKind, 'approval.network_access');
  assert.deepEqual(projection.options.map(option => ({
    optionId: option.optionId,
    labelCode: option.labelCode,
    shortcut: option.shortcut,
  })), [
    { optionId: 'once', labelCode: 'approve_once', shortcut: 'y' },
    { optionId: 'deny', labelCode: 'deny', shortcut: 'escape' },
    { optionId: 'conversation', labelCode: 'approve_conversation', shortcut: 'a' },
    { optionId: 'future', labelCode: 'approve_future', shortcut: 'p' },
  ]);
  assert.equal(JSON.stringify(projection).includes('blocked-egress'), false);
});

test('a later live provider observation revalidates the retained recovered candidate automatically', () => {
  const h = fixture();
  const locked = h.service.revalidateRecoveredCandidate(h.session, {
    providerId: 'codex', viewportText: PROMPT,
  });
  assert.equal(locked.state, 'LOCKED_UNVERIFIED');

  const interaction = getProvider('codex').classifyInteraction(PROMPT, { observedAtMs: 900 });
  assert.equal(h.service.rememberLiveProviderInteraction(h.session, { ...h.tuple, interaction }), true);
  assert.equal(h.service.snapshot(h.session).state, 'VERIFIED_PENDING');
  assert.deepEqual(h.projections.map(item => item.state), [
    'REVALIDATING', 'LOCKED_UNVERIFIED', 'VERIFIED_PENDING',
  ]);
});

test('live proof is bound to the frame where it was observed', () => {
  const h = fixture();
  const interaction = getProvider('codex').classifyInteraction(PROMPT, { observedAtMs: 900 });
  h.service.rememberLiveProviderInteraction(h.session, { ...h.tuple, interaction });
  h.tuple.recoveredFrameSeq += 1;

  const projection = h.service.revalidateRecoveredCandidate(h.session, {
    providerId: 'codex', viewportText: PROMPT,
  });

  assert.equal(projection.state, 'LOCKED_UNVERIFIED');
  assert.equal(projection.reasonCode, 'frame_mismatch');
});

test('execution authorization is level-triggered and revoked by output or process changes', () => {
  const h = fixture();
  const interaction = getProvider('codex').classifyInteraction(PROMPT, { observedAtMs: 900 });
  h.service.rememberLiveProviderInteraction(h.session, { ...h.tuple, interaction });
  const projection = h.service.revalidateRecoveredCandidate(h.session, {
    providerId: 'codex', viewportText: PROMPT,
  });

  assert.equal(h.service.authorizePendingInteraction(h.session, {
    interactionId: projection.interactionId,
    providerId: 'codex',
    promptId: interaction.promptId,
  }).ok, true);

  h.tuple.outputGeneration += 1;
  const outputRace = h.service.authorizePendingInteraction(h.session, {
    interactionId: projection.interactionId,
    providerId: 'codex',
    promptId: interaction.promptId,
  });
  assert.deepEqual(outputRace, { ok: false, reasonCode: 'stale_output_generation' });
  assert.equal(h.service.snapshot(h.session).state, 'LOCKED_UNVERIFIED');

  const h2 = fixture();
  h2.service.rememberLiveProviderInteraction(h2.session, { ...h2.tuple, interaction });
  const projection2 = h2.service.revalidateRecoveredCandidate(h2.session, {
    providerId: 'codex', viewportText: PROMPT,
  });
  h2.tuple.processGeneration += 1;
  assert.equal(h2.service.authorizePendingInteraction(h2.session, {
    interactionId: projection2.interactionId,
    providerId: 'codex',
    promptId: interaction.promptId,
  }).reasonCode, 'stale_process_generation');

  const h3 = fixture();
  h3.service.rememberLiveProviderInteraction(h3.session, { ...h3.tuple, interaction });
  const projection3 = h3.service.revalidateRecoveredCandidate(h3.session, {
    providerId: 'codex', viewportText: PROMPT,
  });
  h3.tuple.humanInputGeneration += 1;
  assert.equal(h3.service.authorizePendingInteraction(h3.session, {
    interactionId: projection3.interactionId,
    providerId: 'codex',
    promptId: interaction.promptId,
  }).reasonCode, 'stale_human_input_generation');

  const h4 = fixture();
  h4.service.rememberLiveProviderInteraction(h4.session, { ...h4.tuple, interaction });
  const projection4 = h4.service.revalidateRecoveredCandidate(h4.session, {
    providerId: 'codex', viewportText: PROMPT,
  });
  h4.tuple.recoveredFrameSeq += 1;
  assert.equal(h4.service.authorizePendingInteraction(h4.session, {
    interactionId: projection4.interactionId,
    providerId: 'codex',
    promptId: interaction.promptId,
  }).reasonCode, 'stale_recovered_frame');
});

test('level-triggered snapshot revokes expired or no-longer-live authority', () => {
  const h = fixture();
  const interaction = getProvider('codex').classifyInteraction(PROMPT, { observedAtMs: 900 });
  h.service.rememberLiveProviderInteraction(h.session, { ...h.tuple, interaction });
  h.service.revalidateRecoveredCandidate(h.session, { providerId: 'codex', viewportText: PROMPT });
  h.setNow(3_100);
  assert.equal(h.service.snapshot(h.session).state, 'LOCKED_UNVERIFIED');
  assert.equal(h.service.snapshot(h.session).reasonCode, 'live_evidence_expired');

  const live = { value: true };
  const h2 = fixture();
  const service = createRecoveredPromptRescueService({
    now: () => 1_000,
    isLiveSession: () => live.value,
    classifyProviderInteraction: (text, providerId) => (
      getProvider(providerId).classifyInteraction(text, { observedAtMs: 900 })
    ),
    currentTuple: () => ({ ...h2.tuple, nowMs: 1_000 }),
  });
  service.rememberLiveProviderInteraction(h2.session, { ...h2.tuple, interaction });
  service.revalidateRecoveredCandidate(h2.session, { providerId: 'codex', viewportText: PROMPT });
  live.value = false;
  assert.equal(service.snapshot(h2.session).reasonCode, 'session_not_live');
});

test('unsupported recovered provider copy stays locked and never exposes raw bytes', () => {
  const h = fixture();
  const projection = h.service.revalidateRecoveredCandidate(h.session, {
    providerId: 'codex',
    viewportText: 'A historical question with no supported provider interaction',
  });
  assert.equal(projection.state, 'LOCKED_UNVERIFIED');
  assert.equal(projection.reasonCode, 'provider_prompt_unsupported');
  assert.equal(JSON.stringify(projection).includes('historical question'), false);
});

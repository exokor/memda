'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  RESCUE_STATE,
  createRecoveredPromptCandidate,
  createLiveProviderEvidence,
  decideRecoveredPromptRescue,
} = require('../lib/recovered-prompt-rescue');
const { getProvider } = require('../providers');

const CODEX_NETWORK_APPROVAL = [
  'Do you want to approve network access to "blocked-egress.example.invalid"?',
  '',
  'Environment: local',
  '',
  'Reason: blocked-egress.example.invalid is not in the allowed_domains',
  '',
  '› 1. Yes, just this once (y)',
  '  2. Yes, and allow this host for this conversation (a)',
  '  3. Yes, and allow this host in the future (p)',
  '  4. No, and tell Codex what to do differently (esc)',
  'Press enter to confirm or esc to cancel or o to open thread',
].join('\n');

function interaction(at = 1_000) {
  return getProvider('codex').classifyInteraction(CODEX_NETWORK_APPROVAL, { observedAtMs: at });
}

function tuple(overrides = {}) {
  return {
    sessionId: 'session-a',
    providerId: 'codex',
    resumeGeneration: 7,
    processGeneration: 3,
    activationEpoch: 12,
    outputGeneration: 41,
    recoveredFrameSeq: 1842,
    nowMs: 1_000,
    ...overrides,
  };
}

test('a recovered provider prompt is candidate-only and contains no raw prompt or input bytes', () => {
  const candidate = createRecoveredPromptCandidate({
    ...tuple(),
    interaction: interaction(),
  });

  assert.equal(candidate.authority, 'candidate_only');
  assert.equal(candidate.providerId, 'codex');
  assert.equal(candidate.promptKind, 'approval.network_access');
  assert.match(candidate.sessionIdHash, /^[a-f0-9]{16}$/);
  assert.match(candidate.promptFingerprint, /^[a-f0-9]{32}$/);
  assert.match(candidate.optionShapeDigest, /^[a-f0-9]{32}$/);
  assert.equal(JSON.stringify(candidate).includes('blocked-egress'), false);
  assert.equal(JSON.stringify(candidate).includes('bytes'), false);
  assert.equal(Object.isFrozen(candidate), true);
});

test('exact live provider evidence verifies one recovered candidate without granting raw terminal input', () => {
  const admitted = interaction();
  const candidate = createRecoveredPromptCandidate({ ...tuple(), interaction: admitted });
  const evidence = createLiveProviderEvidence({
    ...tuple({ nowMs: 1_100 }),
    interaction: admitted,
    evidenceSource: 'provider_native',
    ttlMs: 1_500,
  });
  const decision = decideRecoveredPromptRescue({
    candidate,
    evidence: [evidence],
    current: tuple({ nowMs: 1_200 }),
  });

  assert.equal(decision.state, RESCUE_STATE.VERIFIED_PENDING);
  assert.equal(decision.reasonCode, 'exact_live_match');
  assert.equal(decision.interaction, admitted);
  // This test used to also assert
  // `projectRecoveredPromptInputOwnership(...)`'s return shape here. That wrapper
  // (lib/recovered-prompt-rescue.js) did nothing but call the now-deleted client-side
  // `projectInputOwnership` (public/js/resume-state.js, removed by this change) and had
  // zero callers of its own outside this file -- deleted along with it rather than rewritten,
  // since raw-input gating is decided exclusively by the live
  // `_terminalInputOwnershipForSession`/`decideTerminalInput` path now, which takes no
  // rescue-decision input at all.
});

test('mismatch, ambiguity, stale evidence, future evidence, and output races fail closed', () => {
  const admitted = interaction();
  const candidate = createRecoveredPromptCandidate({ ...tuple(), interaction: admitted });
  const exact = createLiveProviderEvidence({
    ...tuple({ nowMs: 1_050 }),
    interaction: admitted,
    evidenceSource: 'provider_native',
    ttlMs: 1_000,
  });
  const otherPrompt = getProvider('codex').classifyInteraction(
    CODEX_NETWORK_APPROVAL.replace('blocked-egress.example.invalid', 'example.invalid'),
    { observedAtMs: 1_050 },
  );
  const mismatch = createLiveProviderEvidence({
    ...tuple({ nowMs: 1_050 }),
    interaction: otherPrompt,
    evidenceSource: 'provider_native',
    ttlMs: 1_000,
  });
  const duplicateExact = createLiveProviderEvidence({
    ...tuple({ nowMs: 1_060 }),
    interaction: admitted,
    evidenceSource: 'provider_native',
    ttlMs: 1_000,
  });
  const future = createLiveProviderEvidence({
    ...tuple({ nowMs: 1_500 }),
    interaction: admitted,
    evidenceSource: 'provider_native',
    ttlMs: 500,
  });
  const otherFrame = createLiveProviderEvidence({
    ...tuple({ nowMs: 1_050, recoveredFrameSeq: 1843 }),
    interaction: admitted,
    evidenceSource: 'provider_native',
    ttlMs: 1_000,
  });

  const cases = [
    ['mismatch', [mismatch], tuple({ nowMs: 1_100 }), 'prompt_mismatch'],
    ['ambiguous', [exact, duplicateExact], tuple({ nowMs: 1_100 }), 'ambiguous_live_match'],
    ['stale', [exact], tuple({ nowMs: 2_100 }), 'live_evidence_expired'],
    ['future', [future], tuple({ nowMs: 1_100 }), 'live_evidence_future'],
    ['frame race', [otherFrame], tuple({ nowMs: 1_100 }), 'frame_mismatch'],
    ['current frame race', [exact], tuple({ nowMs: 1_100, recoveredFrameSeq: 1843 }), 'stale_recovered_frame'],
    ['output race', [exact], tuple({ nowMs: 1_100, outputGeneration: 42 }), 'stale_output_generation'],
    ['process race', [exact], tuple({ nowMs: 1_100, processGeneration: 4 }), 'stale_process_generation'],
  ];

  for (const [label, evidence, current, reasonCode] of cases) {
    const result = decideRecoveredPromptRescue({ candidate, evidence, current });
    assert.equal(result.state, RESCUE_STATE.LOCKED_UNVERIFIED, label);
    assert.equal(result.reasonCode, reasonCode, label);
    assert.equal(result.interaction, null, label);
  }
});

test('strict trust boundaries reject unknown fields, raw text, and unsupported enums', () => {
  const admitted = interaction();
  assert.throws(() => createRecoveredPromptCandidate({
    ...tuple(), interaction: admitted, rawPrompt: CODEX_NETWORK_APPROVAL,
  }), /RECOVERED_PROMPT_CANDIDATE_INVALID/);
  assert.throws(() => createLiveProviderEvidence({
    ...tuple(), interaction: admitted, evidenceSource: 'restored_screen',
  }), /RECOVERED_PROMPT_EVIDENCE_INVALID/);
  assert.throws(() => createLiveProviderEvidence({
    ...tuple(), interaction: { ...admitted }, evidenceSource: 'provider_native',
  }), /RECOVERED_PROMPT_EVIDENCE_INVALID/);
  assert.throws(() => createLiveProviderEvidence({
    ...tuple({ recoveredFrameSeq: -1 }), interaction: admitted, evidenceSource: 'provider_native',
  }), /RECOVERED_PROMPT_EVIDENCE_INVALID/);
  assert.throws(() => createLiveProviderEvidence({
    ...tuple({ recoveredFrameSeq: 1.5 }), interaction: admitted, evidenceSource: 'provider_native',
  }), /RECOVERED_PROMPT_EVIDENCE_INVALID/);
});

// 'locked ownership is explicit for
// sync gaps and disconnected sockets' used to live here. It exercised only
// `projectRecoveredPromptInputOwnership` (a thin wrapper with zero callers of its own, itself
// delegating entirely to the now-deleted client-side `projectInputOwnership`) against a static
// fixture -- no live producer (decideRecoveredPromptRescue, the server rescue service, or the
// client's `_terminalInputOwnershipForSession`) is exercised by this case. Deleted with the
// dead producer chain rather than rewritten.

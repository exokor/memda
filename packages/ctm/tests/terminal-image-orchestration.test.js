'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const Orchestration = require('../public/js/terminal-image-orchestration');

test('composer readiness requires a known idle prompt with no blocking UI or restore', () => {
  const ready = {
    composerKnown: true,
    approvalActive: false,
    choiceActive: false,
    restoreActive: false,
    providerWorking: false,
  };
  assert.equal(Orchestration.composerReadyForImage(ready), true);
  for (const key of ['composerKnown', 'approvalActive', 'choiceActive', 'restoreActive', 'providerWorking']) {
    const signals = { ...ready };
    signals[key] = key === 'composerKnown' ? false : true;
    assert.equal(Orchestration.composerReadyForImage(signals), false, key);
  }
});

test('composer readiness: mid-turn escape lets an active composer through a busy provider', () => {
  const base = {
    composerKnown: true, approvalActive: false, choiceActive: false, restoreActive: false, providerWorking: true,
  };
  assert.equal(Orchestration.composerReadyForImage({ ...base, composerActive: false }), false,
    'busy + inactive/stale composer still blocks');
  assert.equal(Orchestration.composerReadyForImage({ ...base, composerActive: true }), true,
    'busy + a genuinely active (type-ahead-able) composer is escaped through');
  // The escape only relaxes providerWorking -- approval/choice/restore still block unconditionally.
  assert.equal(Orchestration.composerReadyForImage({ ...base, composerActive: true, approvalActive: true }), false);
  assert.equal(Orchestration.composerReadyForImage({ ...base, composerActive: true, choiceActive: true }), false);
  assert.equal(Orchestration.composerReadyForImage({ ...base, composerActive: true, restoreActive: true }), false);
  // Not busy: composerActive is irrelevant either way.
  assert.equal(Orchestration.composerReadyForImage({ ...base, providerWorking: false, composerActive: false }), true);
});

test('unconfirmed reconciliation promotes on a new token and fails only on a later empty composer', () => {
  const baseline = { known: true, tokens: [], mutationSeq: 10, content: 'describe this' };
  assert.deepEqual(Orchestration.reconcileUnconfirmed({
    baseline,
    current: { known: true, tokens: [{ label: '[Image #4]' }], mutationSeq: 11, content: 'describe [Image #4]' },
  }), { outcome: 'attached', ordinal: 4, label: '[Image #4]' });
  assert.deepEqual(Orchestration.reconcileUnconfirmed({
    baseline,
    current: { known: true, tokens: [], mutationSeq: 10, content: '' },
  }), { outcome: 'pending' });
});

test('a prompt joined to the live cursor overrides only a stale provider-working signal', () => {
  const activePrompt = {
    composerKnown: true,
    composerActive: true,
    approvalActive: false,
    choiceActive: false,
    restoreActive: false,
    providerWorking: true,
  };
  assert.equal(Orchestration.composerReadyForImage(activePrompt), true);
  assert.equal(Orchestration.composerReadyForImage({ ...activePrompt, composerActive: false }), false,
    'a historical prompt cannot override a live busy signal');
  assert.equal(Orchestration.composerReadyForImage({ ...activePrompt, approvalActive: true }), false,
    'blocking interaction state remains authoritative');
  assert.equal(Orchestration.composerReadyForImage({ ...activePrompt, restoreActive: true }), false,
    'restore state remains authoritative');
});

test('unconfirmed reconciliation tracks attempt history and lets late tokens win over a provisional clear', () => {
  const baseline = Orchestration.captureUnconfirmedBaseline({
    acknowledgement: { composerKnown: true, composerContent: '', composerTokens: [] },
    attemptMutationSeq: 10,
    current: { known: true, tokens: [], mutationSeq: 11, content: '' },
  });
  assert.deepEqual(baseline, {
    known: true,
    tokens: [],
    mutationSeq: 10,
    observationUntilMutationSeq: 11,
    content: '',
  });
  assert.deepEqual(Orchestration.reconcileUnconfirmed({
    baseline,
    current: { known: true, tokens: [], mutationSeq: 11, content: '' },
  }), { outcome: 'failed', reason: 'Provider composer was cleared before the image was confirmed' });
  assert.deepEqual(Orchestration.reconcileUnconfirmed({
    baseline,
    current: { known: true, tokens: [{ label: '[Image #4]' }], mutationSeq: 12, content: 'describe [Image #4]' },
  }), { outcome: 'attached', ordinal: 4, label: '[Image #4]' });
  assert.deepEqual(Orchestration.reconcileUnconfirmed({
    baseline,
    history: [{ known: true, tokens: [], mutationSeq: 11, content: '' }],
    current: { known: true, tokens: [], mutationSeq: 12, content: '' },
  }), { outcome: 'failed', reason: 'Provider composer was cleared before the image was confirmed' });
  assert.deepEqual(Orchestration.reconcileUnconfirmed({
    baseline,
    history: [{ known: true, tokens: [], mutationSeq: 11, content: '/private/draft.png' }],
    current: { known: true, tokens: [], mutationSeq: 12, content: '' },
  }), { outcome: 'failed', reason: 'Provider composer was cleared before the image was confirmed' });
  assert.deepEqual(Orchestration.reconcileUnconfirmed({
    baseline,
    history: [
      { known: true, tokens: [], mutationSeq: 11, content: '' },
      { known: true, tokens: [{ label: '[Image #7]' }], mutationSeq: 12, content: '[Image #7]' },
    ],
    current: { known: true, tokens: [], mutationSeq: 13, content: '' },
  }), { outcome: 'attached', ordinal: 7, label: '[Image #7]' });
});

test('membership scans are inert until a trustworthy reduced count settles', () => {
  const attachments = [
    { clientId: 'a', status: 'attached', label: '[Image #1]' },
    { clientId: 'b', status: 'attached', label: '[Image #2]' },
    { clientId: 'c', status: 'attached', label: '[Image #3]' },
    { clientId: 'failed', status: 'failed', label: '' },
  ];
  const settle = Orchestration.createMembershipSettle({ frames: 3, minSpanMs: 750 });
  const options = {
    attachments,
    observedTokens: [{ label: '[Image #1]' }, { label: '[Image #2]' }],
    scan: { known: true, active: true, markerFound: true },
    settle,
  };
  assert.deepEqual(Orchestration.deriveObservedMembership({ ...options, nowMs: 1000 }).detachedClientIds, []);
  assert.deepEqual(Orchestration.deriveObservedMembership({ ...options, nowMs: 1400 }).detachedClientIds, []);
  assert.deepEqual(Orchestration.deriveObservedMembership({ ...options, nowMs: 1750 }).detachedClientIds, ['c']);
  assert.deepEqual(attachments.map(item => item.clientId), ['a', 'b', 'c', 'failed']);
});

test('token edit window is bounded and can be reopened', () => {
  const editWindow = Orchestration.createTokenEditWindow({ windowMs: 10000 });
  assert.equal(editWindow.active(999), false);
  editWindow.open(1000);
  assert.equal(editWindow.active(1000), true);
  assert.equal(editWindow.active(11000), true);
  assert.equal(editWindow.active(11001), false);
  editWindow.open(12000);
  assert.equal(editWindow.active(12001), true);
});

test('settled trusted reduction deletes only inside an edit window', () => {
  const attachments = [
    { clientId: 'a', status: 'attached', label: '[Image #1]' },
    { clientId: 'b', status: 'attached', label: '[Image #2]' },
  ];
  const scan = { known: true, active: true, markerFound: true };
  const derive = (editWindowActive) => Orchestration.deriveObservedMembership({
    attachments,
    observedTokens: [{ label: '[Image #1]' }],
    scan,
    settle: Orchestration.createMembershipSettle({ frames: 1, minSpanMs: 0 }),
    editWindowActive,
    nowMs: 1000,
  });

  assert.deepEqual(derive(true), {
    visible: [attachments[0]], detachedClientIds: [], confirmedDeletedClientIds: ['b'],
  });
  assert.deepEqual(derive(false), {
    visible: [attachments[0]], detachedClientIds: ['b'], confirmedDeletedClientIds: [],
  });
  const untrusted = Orchestration.deriveObservedMembership({
    attachments,
    observedTokens: [],
    scan: { known: true, active: false, markerFound: true },
    settle: Orchestration.createMembershipSettle({ frames: 1, minSpanMs: 0 }),
    editWindowActive: true,
    nowMs: 1000,
  });
  assert.deepEqual(untrusted.detachedClientIds, []);
  assert.deepEqual(untrusted.confirmedDeletedClientIds, []);
});

test('client glue expires sticky intents and lets edit windows see trusted empty frames', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.match(html, /TERMINAL_TOKEN_EDIT_WINDOW_MS\s*=\s*10000/);
  assert.match(html, /_terminalOpenAttachmentEditWindow\(id, data\)/);
  assert.match(html, /confirmingDelete \|\| editWindowActive/);
  assert.match(html, /pendingExpired/);
  assert.match(html, /editWindowActive && live\.known\s*\?\s*live/);
  assert.match(html, /confirmedDeletedClientIds/);
  assert.match(html, /_terminalScheduleAttachmentMembershipSettle\(id, s, trustedReductionStillSettling\)/);
});

test('partial, inactive, unknown, and unstable membership evidence never detaches', () => {
  const attachments = [
    { clientId: 'a', status: 'attached' },
    { clientId: 'b', status: 'attached' },
  ];
  for (const scan of [
    { known: false, active: true, markerFound: true },
    { known: true, active: false, markerFound: true },
    { known: true, active: true, markerFound: false },
  ]) {
    const settle = Orchestration.createMembershipSettle({ frames: 3, minSpanMs: 750 });
    const result = Orchestration.deriveObservedMembership({
      attachments, observedTokens: [], scan, settle, nowMs: 2000,
    });
    assert.deepEqual(result.detachedClientIds, []);
  }

  const settle = Orchestration.createMembershipSettle({ frames: 3, minSpanMs: 750 });
  const trusted = { known: true, active: true, markerFound: true };
  assert.deepEqual(Orchestration.deriveObservedMembership({
    attachments, observedTokens: [], scan: trusted, settle, nowMs: 0,
  }).detachedClientIds, []);
  assert.deepEqual(Orchestration.deriveObservedMembership({
    attachments, observedTokens: [{ label: '[Image #1]' }], scan: trusted, settle, nowMs: 800,
  }).detachedClientIds, []);
  assert.deepEqual(Orchestration.deriveObservedMembership({
    attachments, observedTokens: [], scan: trusted, settle, nowMs: 1600,
  }).detachedClientIds, []);
});

test('Codex relabel projection follows stable attachment order while Claude keeps cumulative labels', () => {
  const attachments = [
    { clientId: 'b', status: 'attached', label: '[Image #2]' },
    { clientId: 'failed', status: 'failed', label: '' },
  ];
  assert.deepEqual(Orchestration.observedProviderLabelUpdates({
    provider: 'codex', attachments, observedTokens: [{ label: '[Image #1]' }],
  }), [{ clientId: 'b', label: '[Image #1]', ordinal: 1 }]);
  assert.deepEqual(Orchestration.observedProviderLabelUpdates({
    provider: 'claude', attachments, observedTokens: [{ label: '[Image #1]' }],
  }), []);
});

// Identity-keyed detach. The old trigger compared COUNTS
// (`attached.length > observedCount`), so it missed a departed non-attached chip's token
// and, when counts happened to match, popped the WRONG chip off the end of the list.
test('probe case 1: a departed non-attached chip\'s token is consumed first, so the attached sibling is the missing one', () => {
  const attachments = [
    { clientId: 'img2', status: 'indeterminate', providerLabel: '[Image #2]' },
    { clientId: 'img3', status: 'attached', providerLabel: '[Image #3]' },
  ];
  const result = Orchestration.deriveObservedMembership({
    attachments,
    observedTokens: [{ label: '[Image #2]' }],
    scan: { known: true, active: true, markerFound: true },
    settle: Orchestration.createMembershipSettle({ frames: 1, minSpanMs: 0 }),
    editWindowActive: true,
    nowMs: 1000,
  });
  assert.deepEqual(result.confirmedDeletedClientIds, ['img3']);
  assert.deepEqual(result.detachedClientIds, []);
  assert.deepEqual(result.visible.map(item => item.clientId), ['img2']);
});

test('probe case 2: with equal counts the missing label decides, not the tail of the list', () => {
  const attachments = [
    { clientId: 'a', status: 'attached', providerLabel: '[Image #1]' },
    { clientId: 'b', status: 'attached', providerLabel: '[Image #2]' },
  ];
  const result = Orchestration.deriveObservedMembership({
    attachments,
    observedTokens: [{ label: '[Image #2]' }],
    scan: { known: true, active: true, markerFound: true },
    settle: Orchestration.createMembershipSettle({ frames: 1, minSpanMs: 0 }),
    editWindowActive: false,
    nowMs: 1000,
  });
  assert.deepEqual(result.detachedClientIds, ['a'], 'the chip whose label vanished is detached');
  assert.deepEqual(result.confirmedDeletedClientIds, []);
  assert.deepEqual(result.visible.map(item => item.clientId), ['b']);
});

test('both tokens gone detaches every label-keyed attached chip, and plain label strings are accepted', () => {
  const bothGone = Orchestration.deriveObservedMembership({
    attachments: [
      { clientId: 'img2', status: 'indeterminate', providerLabel: '[Image #2]' },
      { clientId: 'img3', status: 'attached', providerLabel: '[Image #3]' },
    ],
    observedTokens: [],
    scan: { known: true, active: true, markerFound: true },
    settle: Orchestration.createMembershipSettle({ frames: 1, minSpanMs: 0 }),
    editWindowActive: true,
    nowMs: 1000,
  });
  assert.deepEqual(bothGone.confirmedDeletedClientIds, ['img3']);

  const strings = Orchestration.deriveObservedMembership({
    attachments: [
      { clientId: 'a', status: 'attached', providerLabel: '[Image #1]' },
      { clientId: 'b', status: 'attached', providerLabel: '[Image #2]' },
    ],
    observedTokens: ['[Image #1]'],
    scan: { known: true, active: true, markerFound: true },
    settle: Orchestration.createMembershipSettle({ frames: 1, minSpanMs: 0 }),
    editWindowActive: false,
    nowMs: 1000,
  });
  assert.deepEqual(strings.detachedClientIds, ['b'], 'a plain string token identifies [Image #1]');

  const providerLabelWins = Orchestration.deriveObservedMembership({
    attachments: [
      { clientId: 'a', status: 'attached', label: '[Image #2]', providerLabel: '[Image #1]' },
      { clientId: 'b', status: 'attached', label: '[Image #1]', providerLabel: '[Image #2]' },
    ],
    observedTokens: ['[Image #1]'],
    scan: { known: true, active: true, markerFound: true },
    settle: Orchestration.createMembershipSettle({ frames: 1, minSpanMs: 0 }),
    editWindowActive: false,
    nowMs: 1000,
  });
  assert.deepEqual(providerLabelWins.detachedClientIds, ['b'], 'providerLabel is the identity; the local staging label is ignored');
});

test('an attached chip whose label is observed is never detached by a sibling\'s missing label', () => {
  const result = Orchestration.deriveObservedMembership({
    attachments: [
      { clientId: 'img1', status: 'attached', providerLabel: '[Image #1]' },
      { clientId: 'img2', status: 'indeterminate', providerLabel: '[Image #2]' },
    ],
    observedTokens: [{ label: '[Image #1]' }],
    scan: { known: true, active: true, markerFound: true },
    settle: Orchestration.createMembershipSettle({ frames: 1, minSpanMs: 0 }),
    editWindowActive: true,
    nowMs: 1000,
  });
  assert.deepEqual(result.detachedClientIds, []);
  assert.deepEqual(result.confirmedDeletedClientIds, []);
  assert.deepEqual(result.visible.map(item => item.clientId), ['img1', 'img2']);
});

// Codex renumbers its labels after a deletion (observedProviderLabelUpdates), so a
// Codex chip keeps today's count rule -- pop from the end.
test('Codex attachments keep the count rule', () => {
  const result = Orchestration.deriveObservedMembership({
    attachments: [
      { clientId: 'a', status: 'attached', providerLabel: '[Image #1]', provider: 'codex' },
      { clientId: 'b', status: 'attached', providerLabel: '[Image #2]', provider: 'codex' },
    ],
    observedTokens: [{ label: '[Image #1]' }],
    scan: { known: true, active: true, markerFound: true },
    settle: Orchestration.createMembershipSettle({ frames: 1, minSpanMs: 0 }),
    editWindowActive: false,
    nowMs: 1000,
  });
  assert.deepEqual(result.detachedClientIds, ['b'], 'the last attached Codex chip is popped, as today');
  assert.deepEqual(result.visible.map(item => item.clientId), ['a']);
});

// No label at all -> the count rule is the only signal left.
test('labelled-free attachments keep the count rule (pop from the end)', () => {
  const result = Orchestration.deriveObservedMembership({
    attachments: [
      { clientId: 'a', status: 'attached' },
      { clientId: 'b', status: 'attached' },
    ],
    observedTokens: [{ label: '[Image #1]' }],
    scan: { known: true, active: true, markerFound: true },
    settle: Orchestration.createMembershipSettle({ frames: 1, minSpanMs: 0 }),
    editWindowActive: false,
    nowMs: 1000,
  });
  assert.deepEqual(result.detachedClientIds, ['b']);
  assert.deepEqual(result.visible.map(item => item.clientId), ['a']);
});

// The settle gate still owns the decision to detach.
test('a label-missing attachment is not detached until the settle gate opens', () => {
  const settle = Orchestration.createMembershipSettle({ frames: 3, minSpanMs: 750 });
  const options = {
    attachments: [{ clientId: 'img3', status: 'attached', providerLabel: '[Image #3]' }],
    observedTokens: [],
    scan: { known: true, active: true, markerFound: true },
    settle,
    editWindowActive: true,
  };
  assert.deepEqual(Orchestration.deriveObservedMembership({ ...options, nowMs: 1000 }), {
    visible: options.attachments, detachedClientIds: [], confirmedDeletedClientIds: [],
  });
  assert.deepEqual(Orchestration.deriveObservedMembership({ ...options, nowMs: 1200 }).confirmedDeletedClientIds, []);
  assert.deepEqual(Orchestration.deriveObservedMembership({ ...options, nowMs: 1900 }).confirmedDeletedClientIds, ['img3']);
});

test('paste event identity suppresses duplicate dispatch but permits a later intentional event', () => {
  const guard = Orchestration.createPasteEventGuard({ ttlMs: 300 });
  const first = {};
  const duplicateBytesNewEvent = {};
  assert.equal(guard.accept(first, 1000), true);
  assert.equal(guard.accept(first, 1100), false);
  assert.equal(guard.accept(duplicateBytesNewEvent, 1100), true);
  assert.equal(guard.accept(first, 1401), true);
});

test('a local staging label without an observed providerLabel keeps the count rule, and a codex session provider disables label keying', () => {
  const run = (attachments, extra) => Orchestration.deriveObservedMembership({
    attachments,
    observedTokens: [{ label: '[Image #2]' }],
    scan: { known: true, active: true, markerFound: true },
    settle: Orchestration.createMembershipSettle({ frames: 1, minSpanMs: 0 }),
    editWindowActive: false,
    nowMs: 1000,
    ...extra,
  });
  const stagingOnly = run([
    { clientId: 'a', status: 'attached', label: '[Image #1]' },
    { clientId: 'b', status: 'attached', label: '[Image #2]' },
  ]);
  assert.deepEqual(stagingOnly.detachedClientIds, ['b'], 'no observed identity: pop from the end as before');
  const codexSession = run([
    { clientId: 'a', status: 'attached', providerLabel: '[Image #1]' },
    { clientId: 'b', status: 'attached', providerLabel: '[Image #2]' },
  ], { provider: 'codex' });
  assert.deepEqual(codexSession.detachedClientIds, ['b'], 'session provider codex renumbers: count rule');
});

// An image SUBMITTED with a prompt leaves the provider composer, so
// its `[Image #N]` label vanishing is NOT a deletion. Without this the chip is marked detached and
// index.html:12235 calls Draft.markUnconfirmed -> "Check before send" on an image already sent.
test('a submitted chip whose composer label is gone is not detached', () => {
  const run = (attachment) => Orchestration.deriveObservedMembership({
    attachments: [attachment],
    observedTokens: [],
    scan: { known: true, active: true, markerFound: true },
    settle: Orchestration.createMembershipSettle({ frames: 1, minSpanMs: 0 }),
    editWindowActive: false,
    nowMs: 1000,
  });
  const byInputId = run({ clientId: 'a', status: 'attached', providerLabel: '[Image #1]', submittedInputId: 'submit_1' });
  assert.deepEqual(byInputId.detachedClientIds, [], 'submittedInputId: never detached');
  assert.deepEqual(byInputId.confirmedDeletedClientIds, []);
  assert.deepEqual(byInputId.visible.map(item => item.clientId), ['a'], 'stays visible');
  const byState = run({ clientId: 'a', status: 'attached', providerLabel: '[Image #1]', state: 'frozen' });
  assert.deepEqual(byState.detachedClientIds, [], "state === 'frozen': never detached");
  assert.deepEqual(byState.visible.map(item => item.clientId), ['a']);
});

// The skip must NOT consume a pool token, or an unsubmitted sibling would be falsely
// detached against the submitted chip's leftover token.
test('the submitted skip does not consume a sibling\'s pool token', () => {
  const attachments = [
    { clientId: 'a', status: 'attached', providerLabel: '[Image #1]', submittedInputId: 'submit_1' },
    { clientId: 'b', status: 'attached', providerLabel: '[Image #2]' },
  ];
  const result = Orchestration.deriveObservedMembership({
    attachments,
    observedTokens: [{ label: '[Image #2]' }],
    scan: { known: true, active: true, markerFound: true },
    settle: Orchestration.createMembershipSettle({ frames: 1, minSpanMs: 0 }),
    editWindowActive: false,
    nowMs: 1000,
  });
  assert.deepEqual(result.detachedClientIds, [], 'neither the submitted nor the observed sibling detaches');
  assert.deepEqual(result.visible.map(item => item.clientId), ['a', 'b']);
});

// An attached chip that was NOT submitted, whose label the owner deleted, still detaches
// exactly as today (probe case 2).
test('an UNSUBMITTED attached chip whose label is gone still detaches', () => {
  const attachments = [
    { clientId: 'a', status: 'attached', providerLabel: '[Image #1]' },
    { clientId: 'b', status: 'attached', providerLabel: '[Image #2]' },
  ];
  const result = Orchestration.deriveObservedMembership({
    attachments,
    observedTokens: [{ label: '[Image #2]' }],
    scan: { known: true, active: true, markerFound: true },
    settle: Orchestration.createMembershipSettle({ frames: 1, minSpanMs: 0 }),
    editWindowActive: false,
    nowMs: 1000,
  });
  assert.deepEqual(result.detachedClientIds, ['a'], 'the unsubmitted chip whose label vanished is detached');
  assert.deepEqual(result.visible.map(item => item.clientId), ['b']);
});

// The edit-window path is unchanged -- an unsubmitted departed chip is a confirmed DELETE,
// not a detach; a submitted chip is excluded from both.
test('the edit-window case is unchanged and also excludes a submitted chip', () => {
  const unsubmitted = Orchestration.deriveObservedMembership({
    attachments: [
      { clientId: 'a', status: 'attached', providerLabel: '[Image #1]' },
      { clientId: 'b', status: 'attached', providerLabel: '[Image #2]' },
    ],
    observedTokens: [{ label: '[Image #1]' }],
    scan: { known: true, active: true, markerFound: true },
    settle: Orchestration.createMembershipSettle({ frames: 1, minSpanMs: 0 }),
    editWindowActive: true,
    nowMs: 1000,
  });
  assert.deepEqual(unsubmitted.confirmedDeletedClientIds, ['b'], 'unchanged: edit window confirms the delete');
  assert.deepEqual(unsubmitted.detachedClientIds, []);
  const submitted = Orchestration.deriveObservedMembership({
    attachments: [
      { clientId: 'a', status: 'attached', providerLabel: '[Image #1]', submittedInputId: 'submit_1' },
    ],
    observedTokens: [],
    scan: { known: true, active: true, markerFound: true },
    settle: Orchestration.createMembershipSettle({ frames: 1, minSpanMs: 0 }),
    editWindowActive: true,
    nowMs: 1000,
  });
  assert.deepEqual(submitted.confirmedDeletedClientIds, [], 'a submitted chip is never a delete candidate either');
  assert.deepEqual(submitted.detachedClientIds, []);
  assert.deepEqual(submitted.visible.map(item => item.clientId), ['a']);
});

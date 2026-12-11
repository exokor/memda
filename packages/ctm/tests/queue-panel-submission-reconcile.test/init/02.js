'use strict';
const S = require('../state');
const installQueue = require('../parts/01-install-queue');
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');



test('a held manual submit result cannot reconcile or finalize a same-id B queue item', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const sessionId = 'manual-queue-send-same-session';
  const itemId = 'same-item';
  const submissionId = 'same-submission';
  const residentA = { id: sessionId, owner: 'A' };
  owners.sessions.set(sessionId, residentA);
  const leaseA = await owners.prepareNextOwner();
  assert.equal(owners.runtime.createAccessFacade().isCurrent(leaseA), true);
  const itemA = {
    id: itemId, _submissionClientMessageId: submissionId, status: 'pending',
    statusUpdatedAt: 1, type: 'inline', title: 'A item', text: 'A payload', images: [],
  };
  const { context, controls, effects } = installQueue.createQueueManualSendContext(owners, sessionId, itemA);
  let notifySubmitEntered;
  let releaseSubmit;
  const submitEntered = new Promise(resolve => { notifySubmitEntered = resolve; });
  context.window.submitPrompt = (targetSessionId, text, options) => {
    effects.submits.push({ targetSessionId, text, options });
    notifySubmitEntered();
    return new Promise(resolve => { releaseSubmit = resolve; });
  };
  let pendingA;
  t.after(async () => {
    owners.runtime.invalidate();
    releaseSubmit?.({ status: 'sent', retryable: false });
    if (pendingA) await pendingA;
  });

  pendingA = vm.runInContext('sendQueueFromPanel()', context);
  const reachedSubmit = await Promise.race([
    submitEntered.then(() => true),
    pendingA.then(() => false, error => { throw error; }),
  ]);
  assert.equal(reachedSubmit, true, 'the actual manual handler must reach its held submit boundary');
  assert.equal(itemA.status, 'confirming', 'A may establish its own synchronous in-flight state before B');
  assert.equal(context.getManualSendInFlight(), true);
  assert.equal(effects.submits.length, 1);

  owners.runtime.invalidate();
  const leaseB = await owners.prepareNextOwner();
  assert.equal(owners.runtime.createAccessFacade().isCurrent(leaseB), true);
  const residentB = { id: sessionId, owner: 'B' };
  owners.sessions.set(sessionId, residentB);
  context.state.token = 'token-B';
  const itemB = {
    id: itemId, _submissionClientMessageId: submissionId, status: 'pending',
    statusUpdatedAt: 22, type: 'inline', title: 'B item', text: 'B payload', images: [],
  };
  const itemsB = [itemB];
  context.qpItems = itemsB;
  context.qpCurrentSession = sessionId;
  context.qpDraftLoadSeq = 44;
  context.qpDraftLoading = false;
  controls.button = { disabled: true, textContent: 'B is sending' };
  const buttonB = controls.button;
  const buttonStateB = { ...buttonB };
  context.setManualSendInFlight(true);
  const beforeAResult = {
    saves: effects.saves, renders: effects.renders,
    waitingClears: effects.waitingClears.length, scrolls: effects.scrolls,
    toasts: effects.toasts.length, submits: effects.submits.length,
  };

  releaseSubmit({ status: 'sent', retryable: false, message: 'A completed' });
  await pendingA;

  assert.equal(context.state.sessions.get(sessionId), residentB);
  assert.equal(context.qpItems, itemsB);
  assert.deepEqual(itemB, {
    id: itemId, _submissionClientMessageId: submissionId, status: 'pending',
    statusUpdatedAt: 22, type: 'inline', title: 'B item', text: 'B payload', images: [],
  }, 'A must not reconcile a same-ID B item from its late submit result');
  assert.deepEqual({ ...buttonB }, buttonStateB);
  assert.equal(context.getManualSendInFlight(), true, 'A must not clear B in-flight state');
  assert.deepEqual({
    saves: effects.saves, renders: effects.renders,
    waitingClears: effects.waitingClears.length, scrolls: effects.scrolls,
    toasts: effects.toasts.length, submits: effects.submits.length,
  }, beforeAResult, 'A must not save, render, clear waiting, scroll, toast, or submit again in B');

  // An unchanged current B action remains fully functional after the stale A completion.
  context.setManualSendInFlight(false);
  buttonB.disabled = false;
  buttonB.textContent = 'Send';
  context.window.submitPrompt = async (targetSessionId, text, options) => {
    effects.submits.push({ targetSessionId, text, options });
    return { status: 'sent', retryable: false, message: 'B completed' };
  };
  const savesBeforeB = effects.saves;
  await vm.runInContext('sendQueueFromPanel()', context);
  assert.equal(itemB.status, 'sent');
  assert.equal(effects.submits.length, 2);
  assert.ok(effects.saves > savesBeforeB);
  assert.equal(effects.waitingClears.at(-1), sessionId);
  assert.equal(effects.scrolls, 1);
  owners.runtime.invalidate();
});

test('an older same-owner queue POST cannot replace a newer ordered queue snapshot or its rows', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const sessionId = 'ordered-auto-queue';
  owners.sessions.set(sessionId, { id: sessionId, owner: 'A' });
  const lease = await owners.prepareNextOwner();
  assert.equal(owners.runtime.createAccessFacade().isCurrent(lease), true);
  const itemsAtClick = [
    { id: 'ordered-1', status: 'pending', statusUpdatedAt: 1, _submissionClientMessageId: 'ordered-sub-1', text: 'first', images: [] },
    { id: 'ordered-2', status: 'pending', statusUpdatedAt: 1, _submissionClientMessageId: 'ordered-sub-2', text: 'second', images: [] },
  ];
  const { context, effects } = installQueue.createQueueManualSendContext(owners, sessionId, itemsAtClick[0]);
  context.qpItems = itemsAtClick;
  context.qpMode = 'auto';
  installQueue.installActualQueueSnapshotOrdering(context, effects);
  const older = {
    sessionId, revision: 8, updatedAt: 10, mode: 'auto', status: 'active',
    items: itemsAtClick.map(item => ({ id: item.id, status: 'sending' })),
  };
  const held = installQueue.holdQueueNativeJson(older);
  context.fetch = async () => held.response;
  let pending;
  t.after(async () => {
    owners.runtime.invalidate();
    held.release();
    if (pending) await pending;
  });

  pending = vm.runInContext('sendQueueFromPanel()', context);
  const reachedBody = await Promise.race([
    held.entered.then(() => true),
    pending.then(() => false, error => { throw error; }),
  ]);
  assert.equal(reachedBody, true, 'the actual auto-send handler must reach the held native POST JSON body');

  const newerRows = itemsAtClick.map(item => ({ ...item, status: 'sent', statusUpdatedAt: 50 }));
  const newer = {
    sessionId, revision: 9, updatedAt: 50, mode: 'auto', status: 'done',
    items: newerRows.map(item => ({ id: item.id, status: 'sent' })),
  };
  context.qpItems = newerRows;
  context.queueState = newer;
  held.release();
  await pending;

  assert.equal(context.queueState, newer,
    'the runtime-21 ordering guard must reject an older accepted-queue response');
  assert.deepEqual(newerRows.map(item => ({ id: item.id, status: item.status, statusUpdatedAt: item.statusUpdatedAt })), [
    { id: 'ordered-1', status: 'sent', statusUpdatedAt: 50 },
    { id: 'ordered-2', status: 'sent', statusUpdatedAt: 50 },
  ], 'the stale response cannot project old item statuses into the current same-owner rows');
  assert.equal(effects.snapshotApplications, 1,
    'the actual ordered snapshot applier, not a direct queueState assignment, must decide the late response');
});

test('a current same-owner queue POST still projects its newer accepted snapshot', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const sessionId = 'current-auto-queue';
  owners.sessions.set(sessionId, { id: sessionId, owner: 'A' });
  const lease = await owners.prepareNextOwner();
  assert.equal(owners.runtime.createAccessFacade().isCurrent(lease), true);
  const items = [
    { id: 'current-1', status: 'pending', statusUpdatedAt: 1, _submissionClientMessageId: 'current-sub-1', text: 'first', images: [] },
    { id: 'current-2', status: 'pending', statusUpdatedAt: 1, _submissionClientMessageId: 'current-sub-2', text: 'second', images: [] },
  ];
  const { context, effects } = installQueue.createQueueManualSendContext(owners, sessionId, items[0]);
  context.qpItems = items;
  context.qpMode = 'auto';
  context.queueState = { sessionId, revision: 7, status: 'idle', items: [] };
  installQueue.installActualQueueSnapshotOrdering(context, effects);
  const current = {
    sessionId, revision: 8, updatedAt: 80, mode: 'auto', status: 'active',
    items: items.map(item => ({ id: item.id, status: 'sending' })),
  };
  const held = installQueue.holdQueueNativeJson(current);
  context.fetch = async () => held.response;
  let pending;
  t.after(async () => {
    owners.runtime.invalidate();
    held.release();
    if (pending) await pending;
  });

  pending = vm.runInContext('sendQueueFromPanel()', context);
  assert.equal(await Promise.race([
    held.entered.then(() => true), pending.then(() => false, error => { throw error; }),
  ]), true, 'the actual auto-send handler must reach the native response body');
  held.release();
  await pending;

  assert.deepEqual(context.queueState, current);
  const projectionDiagnostics = {
    queueRenders: effects.queueRenders || 0,
    snapshotApplications: effects.snapshotApplications || 0,
    rowCount: context.qpItems.length,
    agentDraftSaves: effects.agentDraftSaves || 0,
    toastCount: effects.toasts.length,
    toastTypes: effects.toasts.map(([, options]) => options?.type || 'unspecified'),
  };
  assert.deepEqual(items.map(item => item.status), ['sending', 'sending'],
    `current same-owner queue projection diagnostic (fixture counters only): ${JSON.stringify(projectionDiagnostics)}`);
});

test('a held sent result cannot finalize a same-owner replacement row with a fresh submission identity', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const sessionId = 'manual-fresh-identity-after-edit';
  const itemId = 'same-editable-item';
  const originalSubmissionId = 'original-submission-id';
  owners.sessions.set(sessionId, { id: sessionId, owner: 'A' });
  const lease = await owners.prepareNextOwner();
  assert.equal(owners.runtime.createAccessFacade().isCurrent(lease), true);
  const original = {
    id: itemId, _submissionClientMessageId: originalSubmissionId, status: 'pending',
    statusUpdatedAt: 1, type: 'inline', title: 'Original', text: 'original payload', images: [],
  };
  const { context, effects } = installQueue.createQueueManualSendContext(owners, sessionId, original);
  let entered;
  let release;
  const submitEntered = new Promise(resolve => { entered = resolve; });
  context.window.submitPrompt = (targetSessionId, text, options) => {
    effects.submits.push({ targetSessionId, text, options });
    entered();
    return new Promise(resolve => { release = resolve; });
  };
  let pending;
  t.after(async () => {
    owners.runtime.invalidate();
    release?.({ status: 'sent', retryable: false, message: 'original accepted' });
    if (pending) await pending;
  });

  pending = vm.runInContext('sendQueueFromPanel()', context);
  assert.equal(await Promise.race([
    submitEntered.then(() => true), pending.then(() => false, error => { throw error; }),
  ]), true, 'the actual manual handler must reach the held original submit');
  assert.equal(effects.submits[0].options.clientMessageId, originalSubmissionId);

  const replacement = {
    id: itemId, _submissionClientMessageId: 'fresh-edited-submission-id', status: 'pending',
    statusUpdatedAt: 20, type: 'inline', title: 'Edited', text: 'edited payload', images: [],
  };
  context.qpItems = [replacement];
  release({ status: 'sent', retryable: false, message: 'original accepted' });
  await pending;

  assert.equal(replacement.status, 'pending',
    'the old accepted response must not mark a newer same-item-ID submission sent');
  assert.equal(replacement._submissionClientMessageId, 'fresh-edited-submission-id');
  assert.equal(replacement.text, 'edited payload');
  assert.equal(effects.submits.length, 1, 'the original backend acceptance remains independent; no replay is started');
});

test('manual queue send fails closed before submit after raw auth changes without UI reprepare', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const sessionId = 'manual-queue-send-raw-auth';
  owners.sessions.set(sessionId, { id: sessionId, owner: 'A' });
  const leaseA = await owners.prepareNextOwner();
  const item = {
    id: 'raw-auth-item', _submissionClientMessageId: 'raw-auth-submission', status: 'pending',
    statusUpdatedAt: 1, type: 'inline', title: 'Pending', text: 'Pending prompt', images: [],
  };
  const { context, controls, effects } = installQueue.createQueueManualSendContext(owners, sessionId, item);
  t.after(() => owners.runtime.invalidate());
  owners.changeOwnerWithoutPrepare();
  assert.equal(owners.window.CTMRootPrivateAccess.capture(), leaseA,
    'raw auth changes while the genuine prepared A facade remains installed');
  const buttonBefore = { ...controls.button };

  await vm.runInContext('sendQueueFromPanel()', context);

  assert.equal(effects.submits.length, 0,
    'the manual action must not call submitPrompt for a fresh-auth-invalid original owner');
  assert.equal(item.status, 'pending', 'denial precedes the confirming-state transition');
  assert.deepEqual({ ...controls.button }, buttonBefore);
  assert.equal(effects.saves, 0);
  assert.equal(effects.renders, 0);
});

test('current substituted manual send preserves ordered text and Enter steps', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const sessionId = 'manual-ordered-steps';
  owners.sessions.set(sessionId, { id: sessionId, owner: 'A' });
  await owners.prepareNextOwner();
  const item = { id: 'ordered-item', status: 'pending', text: 'ordered payload', images: [] };
  const { context, effects } = installQueue.createQueueManualSendContext(owners, sessionId, item);
  context.window.TerminalQueuePlan.buildTerminalQueuePlan = () => ({
    substituted: true, steps: [{ data: 'text', holdMs: 0 }, { data: 'Enter', holdMs: 0 }],
  });
  t.after(() => owners.runtime.invalidate());

  await vm.runInContext('sendQueueFromPanel()', context);

  assert.deepEqual(effects.inputWrites, ['text', 'Enter']);
  assert.equal(effects.submits.length, 0, 'the substituted transport path remains distinct from submitPrompt');
});

test('owner retirement during a substituted step delay prevents the following Enter write', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const sessionId = 'manual-retired-step';
  owners.sessions.set(sessionId, { id: sessionId, owner: 'A' });
  await owners.prepareNextOwner();
  const timers = new Map();
  let timerId = 0;
  const { context, effects } = installQueue.createQueueManualSendContext(owners, sessionId,
    { id: 'retired-item', status: 'pending', text: 'retired payload', images: [] }, {
      setTimeout(callback) { const id = ++timerId; timers.set(id, callback); return id; },
      clearTimeout(id) { timers.delete(id); },
    });
  context.window.TerminalQueuePlan.buildTerminalQueuePlan = () => ({
    substituted: true, steps: [{ data: 'text', holdMs: 25 }, { data: 'Enter', holdMs: 0 }],
  });
  let entered;
  const firstWrite = new Promise(resolve => { entered = resolve; });
  context._sendTerminalInputThroughResumeGate = (_id, data) => { effects.inputWrites.push(data); entered(); };
  let pending;
  t.after(async () => { owners.runtime.invalidate(); if (pending) await pending; });

  pending = vm.runInContext('sendQueueFromPanel()', context);
  await firstWrite;
  owners.runtime.invalidate();
  await pending;

  assert.deepEqual(effects.inputWrites, ['text']);
  assert.equal(timers.size, 0, 'the Root-owned delay is retired with its original owner');
  assert.equal(effects.submits.length, 0);
});

test('an explicit resend under the real Root owner mints a fresh submission ID and dispatches once', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const sessionId = 'root-owned-resend';
  owners.sessions.set(sessionId, { id: sessionId, owner: 'A' });
  await owners.prepareNextOwner();
  const item = { id: 'resend-item', status: 'sent', _submissionClientMessageId: 'old-message-id', text: 'resend payload', images: [] };
  const { context, effects } = installQueue.createQueueManualSendContext(owners, sessionId, item);
  const source = S.extractFunctionSource(S.indexHtml, 'resendQpItem', { kind: 'function' }).text;
  vm.runInContext(`${source}\nthis.resendQpItem = resendQpItem;`, context);
  let dispatched = 0;
  let resentId = '';
  context.sendQueueFromPanel = async (owner, viewOwner) => {
    dispatched += 1;
    assert.equal(context.qpDraftLifetime.current(owner), true);
    assert.equal(context.qpDraftLifetime.current(viewOwner), true);
    resentId = context.qpItemClientMessageId(item);
  };
  t.after(() => owners.runtime.invalidate());

  await vm.runInContext('resendQpItem(0)', context);

  assert.equal(dispatched, 1);
  assert.notEqual(resentId, 'old-message-id');
  assert.equal(item.status, 'pending');
  assert.equal(item._forceResend, true);
  assert.equal(effects.saves, 1);
});

// The queue's explicit resend is one gesture at a time. A double click runs the second
// gesture before the first has returned, so the refusal has to happen BEFORE the async owner
// verification and the identity deletion — sendQueueFromPanel's own _qpManualSendInFlight is only
// consulted after the old identity is already gone and cannot protect it.
test('a double click on the queue resend gesture mints exactly one replacement', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const sessionId = 'root-owned-double-resend';
  owners.sessions.set(sessionId, { id: sessionId, owner: 'A' });
  await owners.prepareNextOwner();
  const item = { id: 'double-resend-item', status: 'sent', _submissionClientMessageId: 'old-id', text: 'payload', images: [] };
  const { context } = installQueue.createQueueManualSendContext(owners, sessionId, item);
  const source = S.extractFunctionSource(S.indexHtml, 'resendQpItem', { kind: 'function' }).text;
  vm.runInContext(`${source}\nthis.resendQpItem = resendQpItem;`, context);
  const dispatchedIds = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  context.sendQueueFromPanel = async () => {
    dispatchedIds.push(context.qpItemClientMessageId(item));
    await gate;
  };
  t.after(() => { release(); owners.runtime.invalidate(); });

  const first = vm.runInContext('resendQpItem(0)', context);
  const second = vm.runInContext('resendQpItem(0)', context);
  release();

  assert.deepEqual(await Promise.all([first, second]), [true, false],
    'the second gesture is refused, the first still completes');
  assert.equal(dispatchedIds.length, 1, 'one click, one replacement');
  assert.notEqual(dispatchedIds[0], 'old-id');
  assert.equal(item._submissionClientMessageId, dispatchedIds[0]);
  assert.equal(item._forceResend, true, 'the fresh-attempt intent survives until its own dispatch');
});

test('Send Next keeps the admitted identity for a retry/none policy and preserves the payload', async t => {
  for (const recoveryAction of ['retry', 'none']) {
    const owners = installQueue.createQueueOwnerFixture();
    const sessionId = `send-next-keeps-id-${recoveryAction}`;
    const item = {
      id: 'keep-item', _submissionClientMessageId: 'kept-submission-id', status: 'pending',
      statusUpdatedAt: 1, type: 'inline', title: 'Keep', text: 'line one\nline two', images: [{ id: 'img-1' }],
      lastAttempt: { at: 5, outcome: 'blocked', message: 'Session is waiting for an approval.', retryable: false, recoveryAction },
    };
    const { context, effects } = await installQueue.createSendNextPolicyFixture(sessionId, item, owners);
    t.after(() => owners.runtime.invalidate());

    await context.sendQueueFromPanel();

    assert.equal(effects.submits.length, 1, `${recoveryAction}: exactly one dispatch`);
    assert.equal(effects.submits[0].options.clientMessageId, 'kept-submission-id',
      `${recoveryAction}: the same admitted request is re-driven, never a second identity`);
    assert.equal(effects.submits[0].text, 'line one\nline two', 'the multiline payload is unchanged');
    assert.equal(item.images.length, 1, 'attachments are untouched');
  }
});

test('Send Next performs the explicit fresh attempt for a resend policy, exactly once', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const sessionId = 'send-next-resend';
  const item = {
    id: 'resend-policy-item', _submissionClientMessageId: 'dead-submission-id', status: 'pending',
    statusUpdatedAt: 1, type: 'inline', title: 'Resend', text: 'resend me\nverbatim', images: [{ id: 'img-1' }],
    lastAttempt: { at: 5, outcome: 'needs_attention', message: 'Permission gone.', retryable: false, recoveryAction: 'resend' },
  };
  const { context, effects } = await installQueue.createSendNextPolicyFixture(sessionId, item, owners);
  t.after(() => owners.runtime.invalidate());

  await context.sendQueueFromPanel();

  assert.equal(effects.submits.length, 1, 'one dispatch, not two');
  assert.notEqual(effects.submits[0].options.clientMessageId, 'dead-submission-id',
    'the certified no-effect recovery is the only path that drops the dead identity');
  assert.equal(item._submissionClientMessageId, effects.submits[0].options.clientMessageId);
  assert.equal(effects.submits[0].text, 'resend me\nverbatim');
  assert.equal(item.images.length, 1, 'the attachment copies travel with the fresh attempt');
  assert.equal(Object.prototype.hasOwnProperty.call(item, '_forceResend'), false,
    'the one-shot click intent is consumed by its own dispatch, never replayed by the next Send Next');
});

test('Send Next never dispatches an item whose outcome is uncertain: review opens instead', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const sessionId = 'send-next-review';
  const item = {
    id: 'review-item', _submissionClientMessageId: 'uncertain-submission-id', status: 'pending',
    statusUpdatedAt: 1, type: 'inline', title: 'Uncertain', text: 'review me first', images: [],
    lastAttempt: { at: 5, outcome: 'needs_attention', message: 'CTM could not confirm this delivery.', retryable: false, recoveryAction: 'review' },
  };
  const { context, effects } = await installQueue.createSendNextPolicyFixture(sessionId, item, owners);
  t.after(() => owners.runtime.invalidate());
  const reviews = [];
  context.window.PromptSubmissionTray = {
    renderItemReview: (record, dependencies) => { reviews.push({ record, isCurrent: dependencies.isCurrent }); return { id: 'row' }; },
  };

  await context.sendQueueFromPanel();

  assert.equal(effects.submits.length, 0, 'an uncertain outcome is never re-dispatched');
  assert.equal(item._submissionClientMessageId, 'uncertain-submission-id', 'nothing was superseded');
  // The old path opened the edit box, which was a dead end: saving unchanged text keeps lastAttempt
  // and the dead id, so Send Next reopened it forever. The explicit review surface replaces it.
  assert.equal(context.qpEditingIdx, -1, 'the edit box is not the review surface any more');
  assert.equal(reviews.length, 1, 'the explicit review surface opens');
  assert.equal(reviews[0].record.text, 'review me first', 'the exact text is what they review');
  assert.equal(reviews[0].record.source, 'queue-panel', 'the record is owned by the queue panel');
  assert.equal(reviews[0].record.clientMessageId, 'uncertain-submission-id');
  assert.equal(reviews[0].isCurrent(reviews[0].record), true, 'the surface is live while its item is');
  assert.equal(item.status, 'pending', 'the item stays pending -- review is not a terminal state');
  const warning = effects.toasts.find(([, options]) => options?.type === 'warning');
  assert.ok(warning, 'the uncertainty is stated, not silent');
});

test('switching to auto mode cannot bypass the review gate and POST an uncertain batch', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const sessionId = 'send-next-review-auto';
  const uncertain = {
    id: 'auto-review-item', _submissionClientMessageId: 'auto-uncertain-id', status: 'pending',
    statusUpdatedAt: 1, type: 'inline', title: 'Uncertain', text: 'uncertain payload', images: [],
    lastAttempt: { at: 5, outcome: 'needs_attention', message: 'CTM could not confirm this delivery.', retryable: false, recoveryAction: 'review' },
  };
  const other = {
    id: 'auto-plain-item', _submissionClientMessageId: 'auto-plain-id', status: 'pending',
    statusUpdatedAt: 1, type: 'inline', title: 'Plain', text: 'plain payload', images: [],
  };
  const { context, effects } = await installQueue.createSendNextPolicyFixture(sessionId, uncertain, owners);
  t.after(() => owners.runtime.invalidate());
  const posts = [];
  context.qpItems = [uncertain, other];
  context.qpMode = 'auto';
  context.fetch = async (url, options) => {
    posts.push([url, options]);
    return new Response('{}', { status: 200 });
  };
  const reviews = [];
  context.window.PromptSubmissionTray = {
    renderItemReview: (record, dependencies) => { reviews.push({ record, isCurrent: dependencies.isCurrent }); return { id: 'row' }; },
  };

  await context.sendQueueFromPanel();

  assert.deepEqual(posts, [], 'the auto/multi-item queue POST must never carry an uncertain item');
  assert.equal(effects.submits.length, 0, 'nothing was dispatched one-by-one either');
  assert.equal(reviews.length, 1, 'the review surface opens instead');
  assert.equal(reviews[0].record.clientMessageId, 'auto-uncertain-id');
  assert.equal(uncertain.status, 'pending', 'the uncertain item keeps its pending state');
  assert.equal(uncertain._submissionClientMessageId, 'auto-uncertain-id', 'and its dead identity stays put');
  assert.equal(context.getManualSendInFlight(), false, 'no manual send was left in flight');
});

test('an item with no recorded attempt keeps the historical same-ID Send Next behavior', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const sessionId = 'send-next-no-history';
  const item = {
    id: 'fresh-item', _submissionClientMessageId: 'fresh-submission-id', status: 'pending',
    statusUpdatedAt: 1, type: 'inline', title: 'Fresh', text: 'never sent', images: [],
  };
  const { context, effects } = await installQueue.createSendNextPolicyFixture(sessionId, item, owners);
  t.after(() => owners.runtime.invalidate());

  await context.sendQueueFromPanel();

  assert.equal(effects.submits.length, 1);
  assert.equal(effects.submits[0].options.clientMessageId, 'fresh-submission-id');
});

test('a tray resend for a prompt the queue still owns is driven through the owner-fenced item action', async () => {
  const fixture = installQueue.createRecoveryRouteFixture();
  const record = { clientMessageId: 'sub-1', sessionId: 'session-A', status: 'failed', recoveryAction: 'resend' };

  const result = await S.subject.routeTrayRecovery('resend', record, {}, fixture.deps);

  assert.equal(result, true);
  assert.deepEqual(fixture.calls, [['resendItem', 0], ['manager.dismiss', 'sub-1']],
    'the queue item is re-driven once, and the stale manager row retires only after that');
});

test('a tray resend never touches another session, and never mints an identity for a moved-on item', async () => {
  // The tab switched between the gesture and this call: the panel's items belong to another session.
  const otherSession = installQueue.createRecoveryRouteFixture({
    viewedSession: 'session-B',
    items: [{ id: 'b-item', _submissionClientMessageId: 'sub-1' }],
  });
  await S.subject.routeTrayRecovery('resend',
    { clientMessageId: 'sub-1', sessionId: 'session-A', recoveryAction: 'resend' }, {}, otherSession.deps);
  assert.deepEqual(otherSession.calls, [['manager.resend', 'sub-1', { confirmUncertain: false }]],
    'a record from another session is left to the manager, and never mutates the visible queue');
  assert.equal(otherSession.deps.getItems()[0]._submissionClientMessageId, 'sub-1',
    'the other session\'s item is untouched');

  // Same session, but the item already moved to a newer identity: this record's own callbacks may
  // not settle or roll back the current item.
  const superseded = installQueue.createRecoveryRouteFixture({
    items: [{ id: 'item-1', _submissionClientMessageId: 'newer-id' }],
  });
  await S.subject.routeTrayRecovery('resend',
    { clientMessageId: 'sub-1', sessionId: 'session-A', recoveryAction: 'resend' }, {}, superseded.deps);
  assert.deepEqual(superseded.calls, [['manager.resend', 'sub-1', { confirmUncertain: false }]]);
  assert.equal(superseded.deps.getItems()[0]._submissionClientMessageId, 'newer-id',
    'the live item keeps its newer identity');
});

test('the stale original is retired only once its controlled successor really exists', async () => {
  const records = new Map();
  const refusals = [];
  const record = { clientMessageId: 'sub-1', sessionId: 'session-A', recoveryAction: 'resend' };
  const stale = installQueue.createRecoveryRouteFixture({
    items: [],
    manager: {
      records,
      resend: () => { refusals.push('refused'); return Promise.resolve(false); },
      dismiss: id => { refusals.push(['dismiss', id]); return true; },
    },
  });
  await S.subject.routeTrayRecovery('resend', record, {}, stale.deps);
  assert.deepEqual(refusals, ['refused'], 'a refused preflight must not erase the preserved record');

  const accepted = installQueue.createRecoveryRouteFixture({
    items: [],
    manager: {
      records,
      resend: (id) => {
        records.set('sub-2', { clientMessageId: 'sub-2', supersedesClientMessageId: id });
        return Promise.resolve(true);
      },
      dismiss: id => { refusals.push(['dismiss', id]); return true; },
    },
  });
  await S.subject.routeTrayRecovery('resend', record, {}, accepted.deps);
  assert.deepEqual(refusals, ['refused', ['dismiss', 'sub-1']],
    'a registered successor is what retires the original row');
});

test('a review confirmation reaches the queue as an explicit confirmed resend', async () => {
  const fixture = installQueue.createRecoveryRouteFixture();
  await S.subject.routeTrayRecovery('resend', { clientMessageId: 'sub-1', sessionId: 'session-A' },
    { confirmUncertain: true }, fixture.deps);
  assert.deepEqual(fixture.calls, [['resendItem', 0], ['manager.dismiss', 'sub-1']],
    'a confirmed review is routed exactly like any other explicit resend');
  // Only the explicit resend gesture is routed at all.
  const ignored = installQueue.createRecoveryRouteFixture();
  assert.equal(await S.subject.routeTrayRecovery('review', { clientMessageId: 'sub-1', sessionId: 'session-A' }, {}, ignored.deps), false);
  assert.equal(await S.subject.routeTrayRecovery('retry', { clientMessageId: 'sub-1', sessionId: 'session-A' }, {}, ignored.deps), false);
  assert.deepEqual(ignored.calls, [], 'review/retry gestures never reach the queue from here');
});

// The tray route validates the record's OWN verdict, and a record the queue
// panel produced is never redirected into a manager resend.
test('a queue-panel record with no exact current item is refused, never redirected to the manager', async () => {
  const redirected = [];
  const manager = {
    records: new Map(),
    resend(id, resendOptions) { redirected.push([id, resendOptions]); return Promise.resolve({ ok: true }); },
    dismiss: () => true,
  };
  const stale = {
    getManager: () => manager, getSessionId: () => 'new-session', getItems: () => [],
    resendItem: async () => true,
  };
  const record = {
    clientMessageId: 'old-id', sessionId: 'old-session', source: 'queue-panel', recoveryAction: 'resend',
  };

  // The panel switched tabs (or the item moved on) between the gesture and this call: the record is
  // left alone. Falling back to the manager here would mint a fresh identity for a prompt the panel
  // still owns -- or send it into another session entirely.
  assert.equal(await S.subject.routeTrayRecovery('resend', record, {}, stale), false);
  assert.deepEqual(redirected, [], 'a queue-owned record never becomes a manager resend');

  // With the exact item still current, the same record travels the queue's own owner-fenced route.
  const items = [{ id: 'item-1', _submissionClientMessageId: 'old-id' }];
  const live = {
    getManager: () => manager, getSessionId: () => 'old-session', getItems: () => items,
    resendItem: async index => index === 0,
  };
  assert.equal(await S.subject.routeTrayRecovery('resend', record, {}, live), true);
});

test('only a resend verdict, or a confirmed review, may start a fresh attempt from the tray', async () => {
  const cases = [
    ['retry', { confirmUncertain: true }, false],
    ['none', { confirmUncertain: true }, false],
    ['review', {}, false],
    ['review', { confirmUncertain: true }, true],
    ['resend', {}, true],
    [undefined, {}, false],
    [undefined, { confirmUncertain: true }, true],
  ];
  for (const [recoveryAction, options, expected] of cases) {
    const fixture = installQueue.createRecoveryRouteFixture();
    const record = { clientMessageId: 'sub-1', sessionId: 'session-A', recoveryAction };
    const result = await S.subject.routeTrayRecovery('resend', record, options, fixture.deps);
    assert.equal(result, expected, `${recoveryAction} with ${JSON.stringify(options)}`);
    assert.deepEqual(fixture.calls, expected ? [['resendItem', 0], ['manager.dismiss', 'sub-1']] : [],
      `${recoveryAction} may only dispatch when its own verdict permits it`);
  }

  // The manager fallback branch obeys the same policy: a same-id retry verdict is never a fresh send.
  const fallback = installQueue.createRecoveryRouteFixture({ items: [] });
  assert.equal(await S.subject.routeTrayRecovery('resend',
    { clientMessageId: 'sub-1', sessionId: 'session-A', source: 'prompts-tab', recoveryAction: 'retry' },
    { confirmUncertain: true }, fallback.deps), false);
  assert.deepEqual(fallback.calls, [], 'a retry verdict cannot reach the manager as a fresh attempt');
});

test('the review surface snapshots the exact item and is live only while that identity holds', () => {
  const item = {
    id: 'guard-item', _submissionClientMessageId: 'guard-id', status: 'pending', text: 'guard text',
    images: [{ id: 'img-1' }],
    lastAttempt: {
      at: 5, outcome: 'needs_attention', message: 'CTM could not confirm this delivery.',
      retryable: false, recoveryAction: 'review',
    },
  };
  const host = installQueue.createItemReviewHost(item);

  assert.equal(S.subject.openItemReview(host.state.items, host.deps), true);
  assert.equal(host.renders.length, 1, 'the page renderer is handed the record');
  const { record, isCurrent } = host.renders[0];
  assert.deepEqual(host.notices, ['CTM could not confirm this delivery.'], 'the server warning is surfaced');
  assert.equal(record.text, 'guard text', 'exactly the preserved text');
  assert.equal(record.images.length, 1, 'the attachments travel with the review');
  assert.equal(record.recoveryAction, 'review');
  assert.equal(record.reviewOnly, true);
  assert.equal(record.source, 'queue-panel');
  assert.equal(host.state.items[0], item, 'the live item is never replaced by the record');
  assert.equal(Object.keys(item).some(key => /review/i.test(key)), false,
    'no review-authority flag is written onto the item (nothing to survive a reload)');
  assert.equal(isCurrent(record), true, 'live while the same page state holds');

  host.state.sessionId = 'session-B';
  assert.equal(isCurrent(record), false, 'a session switch retires the review');
  host.state.sessionId = 'session-A';

  host.state.manager = { records: new Map() };
  assert.equal(isCurrent(record), false, 'a different manager identity retires the review');
  host.state.manager = host.manager;

  const originalItems = host.state.items;
  host.state.items = host.state.items.slice();
  assert.equal(isCurrent(record), false, 'a replaced items array retires the review');
  host.state.items = originalItems;
  assert.equal(isCurrent(record), true, 'the same captured state is live again');

  item._submissionClientMessageId = 'newer-id';
  assert.equal(isCurrent(record), false, 'an item that moved to a newer identity is no longer this review');
  item._submissionClientMessageId = 'guard-id';
  assert.equal(isCurrent(record), true);

  originalItems.length = 0;
  assert.equal(isCurrent(record), false, 'a removed item retires the review');
});

test('an unchanged review confirmation dispatches once through the owner-fenced resend, then retires', async () => {
  const item = {
    id: 'confirm-item', _submissionClientMessageId: 'confirm-id', status: 'pending',
    text: 'unchanged preserved text', images: [],
    lastAttempt: {
      at: 5, outcome: 'needs_attention', message: 'uncertain', retryable: false, recoveryAction: 'review',
    },
  };
  const resends = [];
  const items = [item];
  const manager = { records: new Map(), dismiss: () => true };
  const deps = {
    getManager: () => manager,
    getSessionId: () => 'session-A',
    getItems: () => items,
    resendItem: async index => { resends.push(index); return true; },
  };

  assert.equal(S.subject.openItemReview(items, deps), true);
  assert.deepEqual(resends, [], 'opening the review sends nothing');
  const record = S.subject.buildReviewRecord(item, deps);
  assert.equal(item.text, 'unchanged preserved text', 'the item is untouched by the review');

  // Review alone is never a send, not even with the exact item in front of it.
  assert.equal(await S.subject.routeTrayRecovery('resend', record, {}, deps), false);
  assert.deepEqual(resends, [], 'an unconfirmed review never dispatches');

  assert.equal(await S.subject.routeTrayRecovery('resend', record, { confirmUncertain: true }, deps), true);
  assert.deepEqual(resends, [0], 'the confirmation is the queue\'s own owner-fenced resend, exactly once');

  // That controlled dispatch drops the dead identity, which retires the review surface with it.
  delete item._submissionClientMessageId;
  assert.equal(S.subject.createReviewGuard(record, item, deps)(record), false,
    'the confirmed review does not outlive the identity it acted on');
});

test('an item with no recorded attempt keeps the historical same-ID Send Next behavior', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const sessionId = 'send-next-no-history';
  const item = {
    id: 'fresh-item', _submissionClientMessageId: 'fresh-submission-id', status: 'pending',
    statusUpdatedAt: 1, type: 'inline', title: 'Fresh', text: 'never sent', images: [],
  };
  const { context, effects } = await installQueue.createSendNextPolicyFixture(sessionId, item, owners);
  t.after(() => owners.runtime.invalidate());

  await context.sendQueueFromPanel();

  assert.equal(effects.submits.length, 1);
  assert.equal(effects.submits[0].options.clientMessageId, 'fresh-submission-id');
});

test('a failure result recorded from the direct reply carries the typed recovery verdict forward', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const sessionId = 'send-next-direct-result';
  const item = {
    id: 'direct-item', _submissionClientMessageId: 'direct-submission-id', status: 'pending',
    statusUpdatedAt: 1, type: 'inline', title: 'Direct', text: 'direct payload', images: [],
  };
  owners.sessions.set(sessionId, { id: sessionId, owner: 'A' });
  await owners.prepareNextOwner();
  const { context, effects } = installQueue.createQueueManualSendContext(owners, sessionId, item);
  context.window.submitPrompt = async () => ({
    status: 'blocked', retryable: false, recoveryAction: 'review',
    code: 'root_job_unresolved', message: 'CTM could not safely confirm this desktop delivery.',
  });
  t.after(() => owners.runtime.invalidate());

  await context.sendQueueFromPanel();

  assert.equal(effects.submits.length, 0, 'the submit is stubbed to refuse');
  assert.equal(item.status, 'pending', 'a failed send is never a terminal state');
  assert.equal(item.lastAttempt.recoveryAction, 'review', 'the next Send Next follows the server verdict');
  assert.equal(item.lastAttempt.reason, 'root_job_unresolved');
  assert.equal(item.lastAttempt.message, 'CTM could not safely confirm this desktop delivery.');
});

test('queue sync does not publish a held A response into a genuine same-id B owner', async () => {
  const owners = installQueue.createQueueOwnerFixture();
  const leaseA = await owners.prepareNextOwner();
  assert.equal(owners.runtime.createAccessFacade().isCurrent(leaseA), true);
  const residentA = { id: 'same-session', owner: 'A' };

  let releaseBody;
  let enteredBody;
  const bodyEntered = new Promise(resolve => { enteredBody = resolve; });
  const effects = { apply: [], render: 0, handle: 0, sync: [] };
  const response = new Response(JSON.stringify({ sessionId: 'same-session', items: [{ id: 'A-only' }] }), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  });
  const nativeJson = response.json.bind(response);
  response.json = () => {
    enteredBody();
    return new Promise(resolve => { releaseBody = () => nativeJson().then(resolve); });
  };

  const context = vm.createContext({
    fetch: async () => response,
    state: { token: 'token-A', sessions: new Map([['same-session', residentA]]) },
    qpCurrentSession: 'same-session',
    qpDraftLoadSeq: 12,
    AbortSignal,
    window: { MemdaSession: { handleQueueState: () => { effects.handle += 1; } } },
    MemdaSession: { handleQueueState: () => { effects.handle += 1; } },
    applyQueueStateSnapshot: data => { effects.apply.push(data); return true; },
    renderQueueBar: () => { effects.render += 1; },
    syncQpItemsFromQueueState: data => { effects.sync.push(data); return true; },
    qpDraftFailureDetail() {},
  });
  owners.window.MemdaSession = { handleQueueState: () => { effects.handle += 1; } };
  context.ownerFixture = owners;
  installQueue.installQueueSyncSubject(context);

  const pending = vm.runInContext('syncQpDraftWithServerQueue("same-session", 12)', context);
  await bodyEntered;
  owners.runtime.invalidate();
  const leaseB = await owners.prepareNextOwner();
  assert.equal(owners.runtime.createAccessFacade().isCurrent(leaseB), true);
  const residentB = { id: 'same-session', owner: 'B' };
  context.state.sessions.set('same-session', residentB);
  context.state.token = 'token-B';
  releaseBody();
  assert.equal(await pending, false,
    'a held response must be abandoned after its genuine A owner is retired');
  assert.equal(effects.apply.length, 0, 'A must not publish its held queue snapshot into B');
  assert.equal(effects.sync.length, 0, 'A must not reconcile its held queue items into B');
  assert.equal(effects.render, 0);
  assert.equal(effects.handle, 0);
  assert.equal(context.state.sessions.get('same-session'), residentB,
    'same-id resident replacement remains B while stale A queue effects arrive');

  // The current-owner path remains live, so the fixture proves both sides of
  // the ownership boundary instead of merely suppressing all queue updates.
  const currentResponse = new Response(JSON.stringify({ sessionId: 'same-session', items: [] }), { status: 200 });
  context.fetch = async () => currentResponse;
  assert.equal(await vm.runInContext('syncQpDraftWithServerQueue("same-session", 12)', context), true);
  assert.equal(effects.apply.length, 1);
  assert.equal(effects.sync.length, 1);
  owners.runtime.invalidate();
});

test('completed Queue Builder operations do not accumulate per-operation root retirement disposers', async () => {
  const owners = installQueue.createQueueOwnerFixture();
  const resident = { id: 'same-session' };
  const retiredContexts = [];
  const lease = await owners.prepareNextOwner();
  const context = vm.createContext({
    fetch: async () => new Response(JSON.stringify({ sessionId: 'same-session', items: [] }), { status: 200 }),
    state: { token: 'token-A', sessions: new Map([['same-session', resident]]) },
    qpCurrentSession: 'same-session', qpDraftLoadSeq: 12, AbortSignal,
    window: {}, MemdaSession: { handleQueueState() {} },
    applyQueueStateSnapshot: () => true, renderQueueBar() {}, syncQpItemsFromQueueState: () => true,
    qpDraftFailureDetail() {}, qpLifetimeOnRetire: owner => retiredContexts.push(owner),
  });
  context.ownerFixture = owners;
  installQueue.installQueueSyncSubject(context);
  for (let index = 0; index < 8; index += 1) {
    assert.equal(await vm.runInContext('syncQpDraftWithServerQueue("same-session", 12)', context), true);
  }
  owners.runtime.invalidate();
  assert.equal(retiredContexts.length, 1,
    'one original lease disposer should own the bounded active-context registry after operations finish');
  assert.equal(owners.runtime.createAccessFacade().isCurrent(lease), false);
});

test('a late A prompt picker body cannot change genuine same-id B queue state and the current B picker still adds', async t => {
  const owners = installQueue.createQueueOwnerFixture();
  const sessionId = 'picker-same-session';
  const residentA = { id: sessionId, owner: 'A' };
  owners.sessions.set(sessionId, residentA);
  const leaseA = await owners.prepareNextOwner();
  assert.equal(owners.runtime.createAccessFacade().isCurrent(leaseA), true);
  const { context, effects, picker } = installQueue.createQueuePickerContext(owners, sessionId, '41');
  const aItems = [{ id: 'A-existing', type: 'inline', text: 'A draft', title: 'A', status: 'pending', images: [] }];
  const bItems = [{ id: 'B-existing', type: 'inline', text: 'B draft', title: 'B', status: 'pending', images: [] }];
  context.qpItems = aItems;

  let releaseBody;
  let bodyRead;
  let pending;
  const bodyEntered = new Promise(resolve => { context.onPickerBodyEntered = resolve; });
  const responseA = new Response(JSON.stringify({
    title: 'A fetched prompt', content: 'A fetched prompt body',
    images: [{ id: 'A-image', filename: 'private/a.png', file_path: 'private/a.png' }],
  }), { status: 200 });
  const nativeJson = responseA.json.bind(responseA);
  responseA.json = () => new Promise((resolve, reject) => {
    context.onPickerBodyEntered();
    releaseBody = () => {
      if (!bodyRead) bodyRead = nativeJson().then(resolve, reject);
      return bodyRead;
    };
  });
  const requests = [];
  context.fetch = async url => { requests.push(url); return responseA; };
  t.after(async () => {
    owners.runtime.invalidate();
    releaseBody?.();
    if (pending) await pending;
  });

  pending = vm.runInContext('addSelectedPromptToQp()', context);
  const reachedBody = await Promise.race([
    bodyEntered.then(() => true),
    pending.then(() => false, error => { throw error; }),
  ]);
  assert.equal(reachedBody, true, 'actual picker must reach the held native response body');
  assert.match(requests[0], /prompts\/41\?token=token-A$/);

  owners.runtime.invalidate();
  const leaseB = await owners.prepareNextOwner();
  assert.equal(owners.runtime.createAccessFacade().isCurrent(leaseB), true);
  const residentB = { id: sessionId, owner: 'B' };
  context.state.sessions.set(sessionId, residentB);
  context.state.token = 'token-B';
  context.qpCurrentSession = sessionId;
  context.qpDraftLoadSeq = 18;
  context.qpItems = bItems;
  picker.value = '92';
  releaseBody();
  await pending;

  assert.equal(context.qpItems, bItems, 'late A must leave B’s original array in place');
  assert.deepEqual(bItems, [{ id: 'B-existing', type: 'inline', text: 'B draft', title: 'B', status: 'pending', images: [] }]);
  assert.deepEqual({ saves: effects.saves, renders: effects.renders, picker: picker.value }, {
    saves: 0, renders: 0, picker: '92',
  }, 'late A must not save, render, or clear B’s picker selection');

  context.fetch = async url => {
    requests.push(url);
    return new Response(JSON.stringify({
      title: 'Current B prompt', content: 'Current B prompt body',
      images: [{ id: 'B-image', filename: 'nested/current.png', file_path: 'nested/current.png' }],
    }), { status: 200 });
  };
  picker.value = '73';
  await vm.runInContext('addSelectedPromptToQp()', context);
  assert.equal(bItems.length, 2);
  assert.match(requests[1], /prompts\/73\?token=token-B$/);
  assert.equal(bItems[1].type, 'prompt');
  assert.equal(bItems[1].promptId, 73);
  assert.match(bItems[1].id, /^qp-/);
  assert.equal(bItems[1].title, 'Current B prompt');
  assert.equal(bItems[1].text, 'Current B prompt body');
  assert.equal(bItems[1].status, 'pending');
  assert.ok(bItems[1].statusUpdatedAt > 0);
  assert.deepEqual(bItems[1].images, [{
    id: 'B-image', filename: 'nested/current.png', path: 'nested/current.png',
    url: '/api/images/file/current.png',
  }]);
  assert.deepEqual({ saves: effects.saves, renders: effects.renders, picker: picker.value }, {
    saves: 1, renders: 1, picker: '',
  }, 'the unchanged current owner retains the existing add/save/render/clear behavior');
  assert.equal(effects.savedOwners[0].id, sessionId,
    'the persistence callback receives the captured original session target');
  assert.equal(owners.runtime.createAccessFacade().isCurrent(leaseB), true);
});
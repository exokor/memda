'use strict';

// When the top-bar model chip's string becomes "Model unavailable" the hub client emits ONE
// `model-chip-unavailable` client-diag per session per 60 000 ms naming WHICH input was missing. That
// is the instrumentation the diagnostic is answered from — the typed `unknown` of an owner/surface mismatch in
// `modelAuthority`, or the caller's 15 s `modelDetectionStale` promotion — and it is report-only: no
// branch may change what the chip shows.
//
// The beacon lives at SCRIPT scope (`__ctmNoteModelChipUnavailable`), so the module does not export
// it: every case below is driven the way the page drives it, through `sessionModelChipView` — the
// presentation-function return path public/index.html's chip paint calls (`populateModelSwitcher` ->
// `CtmSessionModelPicker.sessionModelChipView` ~:25312, which forwards straight into this module).
//
// Hermetic: the pure presenter is required directly; `window.send` is a stub on the global the script
// resolves, and `Date.now` is a fake clock. No page, no socket, no timer, no child process.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const presentation = require('../public/js/coding-session-model-presentation');

// The field set, exactly (booleans + bounded short strings).
const EXPECTED_DETAIL_KEYS = [
  'detectionStale', 'hasModelId', 'hasModelState', 'healthReason', 'healthStatus',
  'machineHealth', 'ownerCtmSessionId', 'rowId', 'site',
].sort();

const sent = [];
function push(frame) { sent.push(frame); }

let realWindow;
let realDateNow;
let clockMs = 0;

before(() => {
  realWindow = global.window;
  realDateNow = Date.now;
  global.window = { send: push };
  // The fake clock the beacon's 60 s cooldown reads. Every test sets `clockMs` itself.
  Date.now = () => clockMs;
});

after(() => {
  Date.now = realDateNow;
  if (realWindow === undefined) delete global.window; else global.window = realWindow;
});

/** One chip paint, exactly as public/index.html performs it. */
function paint(session, currentModelId, context, presentationArg, modelState) {
  return presentation.sessionModelChipView(presentationArg || {}, modelState === undefined ? null : modelState,
    currentModelId || '', false, context || {}, session);
}

/** The chip's the diagnostic cause 2: no typed authority, the caller's 15 s promotion fired. */
function paintStale(session, context) {
  return paint(session, '', Object.assign({ modelDetectionStale: true }, context));
}

function withSend(stub, run) {
  const saved = global.window.send;
  global.window.send = stub;
  try { return run(); } finally { global.window.send = saved; }
}

function framesFor(id) { return sent.filter((frame) => frame.id === id); }

function assertFrameShape(frame, id) {
  assert.deepEqual(Object.keys(frame).sort(), ['details', 'event', 'id', 'type'], 'the frame shape is the client-diag envelope');
  assert.equal(frame.type, 'client-diag');
  assert.equal(frame.event, 'model-chip-unavailable');
  assert.equal(frame.id, id);
  assert.deepEqual(Object.keys(frame.details).sort(), EXPECTED_DETAIL_KEYS, 'every field, and only those');
}

// ---------------------------------------------------------------------------------------------
// The cooldown, driven by chip paints
// ---------------------------------------------------------------------------------------------

test('the chip emits exactly one frame per session per 60 000 ms', () => {
  sent.length = 0;
  const session = { id: 'cooldown-1' };

  clockMs = 0;
  assert.equal(paintStale(session).text, 'Model unavailable', 'this is the string the beacon is keyed to');
  assert.equal(sent.length, 1, 'the first paint sends');
  paintStale(session);
  assert.equal(sent.length, 1, 'a repaint in the same millisecond is silent');

  clockMs = 59999;
  paintStale(session);
  assert.equal(sent.length, 1, 'still inside the window');

  clockMs = 60000;
  paintStale(session);
  assert.equal(sent.length, 2, 'the window elapsed at exactly 60 s');

  paintStale({ id: 'cooldown-2' });
  assert.equal(sent.length, 3, 'each session owns its own window');
  paintStale(session);
  assert.equal(sent.length, 3, 'and the first session stays cold for another 60 s');
});

// ---------------------------------------------------------------------------------------------
// The frame: fields, strict booleans, bounded values, no model id
// ---------------------------------------------------------------------------------------------

test('the frame carries the field set and never a model id', () => {
  sent.length = 0;
  clockMs = 100000;
  const session = { id: 'fields-1', meta: { machineHealth: 'unreachable' } };
  assert.equal(paintStale(session).text, 'Model unavailable');

  assert.equal(sent.length, 1);
  assertFrameShape(sent[0], 'fields-1');
  assert.deepEqual(sent[0].details, {
    site: 'session-model-chip', hasModelId: false, hasModelState: false, ownerCtmSessionId: '',
    rowId: 'fields-1', healthStatus: '', healthReason: '', machineHealth: 'unreachable',
    detectionStale: true,
  });
});

test('the three flags are real booleans — a truthy non-boolean never rides along', () => {
  sent.length = 0;
  clockMs = 110000;

  // A truthy non-boolean in the caller's context: the chip must still report a strict boolean.
  paint({ id: 'strict-1' }, '', { modelDetectionStale: 'yes' });
  assert.deepEqual([sent[0].details.hasModelId, sent[0].details.hasModelState, sent[0].details.detectionStale], [false, false, true]);
  assert.deepEqual(sent[0].details.hasModelId === false && sent[0].details.detectionStale === true, true);

  // A FALSY non-boolean on the typed-unknown path: the chip is unavailable for the other cause, and
  // the flag is `false`, never the raw 0/'' the caller passed.
  const typed = { typed: true, modelId: null, state: 'unknown' };
  paint({ id: 'strict-2' }, '', { modelDetectionStale: 0 }, typed);
  assert.equal(sent[sent.length - 1].details.detectionStale, false);

  for (const frame of sent) {
    for (const key of ['hasModelId', 'hasModelState', 'detectionStale']) {
      assert.equal(typeof frame.details[key], 'boolean', `${key} is a boolean`);
    }
  }
});

test('every detail value the chip can reach is bounded', () => {
  sent.length = 0;
  clockMs = 120000;
  const session = { id: 'r'.repeat(400), meta: { machineHealth: 'm'.repeat(400) } };
  const typed = { typed: true, modelId: null, state: 'unknown', healthStatus: 'h'.repeat(400), healthReason: 'x'.repeat(400) };
  paint(session, '', { modelDetectionStale: 0 }, typed);

  const details = sent[sent.length - 1].details;
  assert.equal(details.rowId.length, 200, 'rowId is bounded to 200');
  assert.equal(details.machineHealth.length, 40, 'machineHealth is bounded to 40');
  assert.equal(details.healthStatus.length, 40, 'healthStatus is bounded to 40');
  assert.equal(details.healthReason.length, 60, 'healthReason is bounded to 60');
  assert.equal(details.site, 'session-model-chip', 'site is the chip call site');
});

// ---------------------------------------------------------------------------------------------
// Transport failure modes
// ---------------------------------------------------------------------------------------------

test('a throwing window.send never throws out of a paint, and never becomes a storm', () => {
  clockMs = 200000;
  let attempts = 0;
  withSend(() => { attempts += 1; throw new Error('socket exploded'); }, () => {
    assert.doesNotThrow(() => paintStale({ id: 'throw-1' }), 'the beacon is best-effort');
    assert.doesNotThrow(() => paintStale({ id: 'throw-1' }), 'and a repaint is just as harmless');
  });
  assert.equal(attempts, 1, 'the cooldown is armed even though the send threw');
});

test('an absent window.send is a no-op that does not arm the cooldown', () => {
  sent.length = 0;
  clockMs = 210000;
  withSend(undefined, () => {
    assert.doesNotThrow(() => paintStale({ id: 'no-send-1' }));
  });
  assert.equal(framesFor('no-send-1').length, 0, 'nothing was handed over');

  clockMs = 210001;
  paintStale({ id: 'no-send-1' });
  assert.equal(framesFor('no-send-1').length, 1, 'nothing was sent, so nothing was cooled down');
});

test('a session row with no id is never sent', () => {
  sent.length = 0;
  clockMs = 220000;
  assert.doesNotThrow(() => paintStale({}));
  assert.doesNotThrow(() => paintStale(null));
  assert.equal(sent.length, 0, 'the frame id is the session id, so there is nothing to send');
});

// ---------------------------------------------------------------------------------------------
// The two inputs the diagnostic names
// ---------------------------------------------------------------------------------------------

function modelFact(value, extra) {
  return Object.assign({ value, providerId: 'provider-x', selectionKind: null, effort: 'medium', source: 'native:observation', observedAtMs: 10, sourceRevision: 1 }, extra || {});
}

function health(status, reason, owner, lastSuccessRevision) {
  return { status, reason, owner: owner === undefined ? null : owner, lastSuccessRevision: lastSuccessRevision === undefined ? null : lastSuccessRevision };
}

// Cause 1 of the diagnostic: the row's DECLARED owner names another session, so `modelAuthority`
// refuses it as foreign and the presentation is a typed `unknown`. The beacon must show the mismatch
// (`ownerCtmSessionId` ≠ `rowId`) and must NOT carry the model id it was handed.
test('the diagnostic cause 1: a typed unknown (owner/surface mismatch) on the chip names the mismatch', () => {
  sent.length = 0;
  clockMs = 300000;
  const declaredOwner = { ctmSessionId: 'd1a90b0c', agentType: 'codex', providerSessionId: 'thread-current', processGeneration: 41 };
  const session = {
    id: 'hub-row-1',
    model_owner: declaredOwner,
    model_observation_health: health('current', null, declaredOwner, 7),
  };
  const ledger = {
    ctmSessionId: 'd1a90b0c', agentType: 'codex', providerSessionId: 'thread-old', processGeneration: 41, revision: 7,
    selection: modelFact('gpt-6.1-lead-secret', { selectionKind: 'concrete' }),
    resolved: modelFact('gpt-6.1-lead-secret'),
    lastCompletedTurn: modelFact('gpt-6.1-lead-secret', { observedAtMs: 11 }),
  };
  const typed = presentation.presentLeadModelCompat('gpt-6.1-lead-secret', null, ledger, session);
  assert.equal(typed.state, 'unknown', 'the authority (the row) and the ledger (another thread) disagree');
  assert.equal(typed.typed, true);

  const chip = paint(session, 'gpt-6.1-lead-secret', {}, typed, ledger);
  assert.equal(chip.text, 'Model unavailable', 'this is the string the beacon is keyed to');

  assert.equal(sent.length, 1, 'exactly one beacon for the paint');
  assertFrameShape(sent[0], 'hub-row-1');
  assert.deepEqual(sent[0].details, {
    site: 'session-model-chip',
    hasModelId: true,
    hasModelState: true,
    ownerCtmSessionId: 'd1a90b0c',
    rowId: 'hub-row-1',
    healthStatus: 'unavailable',
    healthReason: 'owner_unavailable',
    machineHealth: '',
    detectionStale: false,
  });
  assert.notEqual(sent[0].details.ownerCtmSessionId, sent[0].details.rowId, 'the mismatch is the diagnosis');
  assert.equal(JSON.stringify(sent[0].details).includes('gpt-6.1'), false, 'no model id value may ride along');

  const again = paint(session, 'gpt-6.1-lead-secret', {}, typed, ledger);
  assert.equal(again.text, 'Model unavailable', 'the chip is unchanged by the beacon');
  assert.equal(sent.length, 1, 'one beacon per session per 60 s');
});

// Cause 2 of the diagnostic: the legacy (untyped) path with the caller's 15 s `modelDetectionStale` promotion.
test('the diagnostic cause 2: the detectionStale promotion on the chip is reported as detectionStale', () => {
  sent.length = 0;
  clockMs = 400000;
  const session = { id: 'hub-row-2', meta: { machineHealth: 'unreachable' } };
  assert.equal(paintStale(session).text, 'Model unavailable', 'the 15 s promotion is the other way this string appears');

  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].details, {
    site: 'session-model-chip',
    hasModelId: false,
    hasModelState: false,
    ownerCtmSessionId: '',
    rowId: 'hub-row-2',
    healthStatus: '',
    healthReason: '',
    machineHealth: 'unreachable',
    detectionStale: true,
  });
});

test('no beacon while the chip still shows a model', () => {
  sent.length = 0;
  clockMs = 500000;
  const chip = paint({ id: 'hub-row-3' }, 'gpt-6.1-sol');
  assert.equal(chip.text, 'gpt-6.1-sol');
  assert.equal(sent.length, 0, 'a chip that is not "Model unavailable" is never reported');
});

test('no beacon while the chip is still detecting ("(detecting…)")', () => {
  sent.length = 0;
  clockMs = 600000;
  const chip = paint({ id: 'hub-row-4' });
  assert.equal(chip.text, '(detecting…)', 'the pre-15 s placeholder is not a diagnosis');
  assert.equal(sent.length, 0);
});

// ---------------------------------------------------------------------------------------------
// No-live-process (deferred/parked) sessions expose their stored model, never "Model unavailable"
// ---------------------------------------------------------------------------------------------
//
// A deferred restore placeholder has no live process, so its payload carries an explicit null-owner
// envelope ("nothing is live to observe"). That must NOT be read as "the model is unknown": the row
// was restored with a stored model, and the chip shows it. A LIVE process with an unknown model is
// unchanged — it still shows "Model unavailable" and still beacons.

test('a deferred session with a stored model_id shows the model label, not "Model unavailable"', () => {
  sent.length = 0;
  clockMs = 700000;
  const session = {
    id: 'deferred-1',
    meta: {
      model_id: 'claude-fable-5',
      model_owner: null,
      model_observation_health: health('unavailable', 'owner_unavailable'),
      restoreDeferred: true,
      lifecycleState: 'deferred',
    },
  };
  const chip = paint(session, 'claude-fable-5');
  assert.equal(chip.text, 'claude-fable-5', 'the stored model headlines the chip');
  assert.notEqual(chip.text, 'Model unavailable');
  assert.equal(chip.unknown, false, 'the chip is not an unknown');
  assert.equal(sent.length, 0, 'a chip that shows a model is never reported as unavailable');
});

test('a parked session is the same no-live-process shape (lifecycleState alone is enough)', () => {
  sent.length = 0;
  clockMs = 705000;
  const session = {
    id: 'parked-1',
    meta: {
      model_id: 'claude-opus-5-5',
      model_owner: null,
      model_observation_health: health('unavailable', 'owner_unavailable'),
      lifecycleState: 'parked',
    },
  };
  assert.equal(paint(session, 'claude-opus-5-5').text, 'claude-opus-5-5');
  assert.equal(sent.length, 0);
});

test('a deferred session whose typed unknown carries a restored ledger uses the ledger model', () => {
  sent.length = 0;
  clockMs = 710000;
  const ledger = {
    ctmSessionId: 'deferred-3', agentType: 'claude', providerSessionId: 'p-3', processGeneration: 1, revision: 3,
    resolved: modelFact('claude-opus-5-5', { source: 'db:restore' }),
  };
  const session = {
    id: 'deferred-3',
    meta: { restoreDeferred: true, model_owner: null, model_observation_health: health('unavailable', 'owner_unavailable') },
  };
  // No stored `model_id` on the wire — the model rides the durable ledger only.
  const chip = paint(session, '', {}, undefined, ledger);
  assert.equal(chip.text, 'claude-opus-5-5', 'the durable ledger evidence is presented as last-observed');
  assert.equal(sent.length, 0);
});

test('a deferred session with no stored model is never invented — "Model unavailable" stays', () => {
  sent.length = 0;
  clockMs = 720000;
  const session = {
    id: 'deferred-2',
    meta: { restoreDeferred: true, model_owner: null, model_observation_health: health('unavailable', 'owner_unavailable') },
  };
  assert.equal(paint(session, '').text, 'Model unavailable', 'nothing is stored, so nothing is shown');
});

test('a LIVE process with an ownerless unknown model still shows "Model unavailable"', () => {
  sent.length = 0;
  clockMs = 730000;
  const session = {
    id: 'live-1',
    meta: { lifecycleState: 'live', model_owner: null, model_observation_health: health('unavailable', 'owner_unavailable') },
  };
  const chip = paint(session, '');
  assert.equal(chip.text, 'Model unavailable', 'the fix is scoped to no-live-process rows');
  assert.equal(chip.unknown, true);
  assert.equal(sent.length, 1, 'the live unknown is still reported to the beacon');
});


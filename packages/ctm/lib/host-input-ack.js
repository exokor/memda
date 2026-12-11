'use strict';

// All host transports share this private adapter-provenance and normalized ACK boundary.
// Origin is passed separately to the observer; it never becomes a serializable wire field.
//
// Ack-epoch: a frame and the 'input-ack' it produces are bound to the ADAPTER INSTANCE that
// posted the frame -- not to its sessionId. A sessionId is reused by a recreated or adopted
// incarnation, so identity by sessionId alone lets a stale frame from a destroyed incarnation be
// routed to whoever holds that sessionId now. The binding is an opaque epoch minted here, lazily,
// when an outbound frame is BUILT; an inbound frame never mints one.
const crypto = require('node:crypto');

const MAX_INPUT_EPOCH_LENGTH = 128;
const adapterEpochs = new WeakMap();
// OPTIONAL bounded in-process observers of
// the owned-input boundary. Keyed by the ADAPTER INSTANCE (the same object whose epoch the frames are
// bound to), so an observer can never outlive its incarnation: the WeakMap key holds no strong
// reference, and a destroyed adapter's observer set is collected with it.
const adapterObservers = new WeakMap();
const MAX_INPUT_OBSERVERS = 8;

function isValidInputEpoch(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_INPUT_EPOCH_LENGTH;
}

// REPORT: an observer is diagnostic-only, so a throwing one is contained here and never rethrown into
// the input path. The message is FIXED and content-free -- an observer's exception text (which may
// carry prompt bytes or a path) is never logged.
function reportObserverFailure() {
  console.error('[host-input-ack] owned input observer failed');
}

// In-process only: the observer is handed a frame/ACK ENVELOPE, never a serialized copy, and this
// module never serializes it either. The frame envelope is frozen, so an observer cannot rewrite the
// frame that is about to be posted.
function notifyObservers(adapter, event) {
  const observers = adapterObservers.get(adapter);
  if (!observers || observers.size === 0) return;
  for (const observer of [...observers]) {
    try {
      observer(event);
    } catch {
      reportObserverFailure();
    }
  }
}

/**
 * Observe the ACTUAL owned-input boundary of one adapter: every outbound frame `createOwnedInputFrame`
 * builds for it, and every ACK that already passed the private epoch + live-origin checks.
 *
 * Returns an idempotent cleanup, or null when the observation is REFUSED (an unusable adapter/observer,
 * or the per-adapter cap). A refusal is never a partial grant: nothing is registered, so nothing is
 * observed. Normal input requires no observer at all.
 */
function observeOwnedInput(adapter, observer) {
  if (!adapter || (typeof adapter !== 'object' && typeof adapter !== 'function')) return null;
  if (typeof observer !== 'function') return null;
  let observers = adapterObservers.get(adapter);
  if (!observers) {
    observers = new Set();
    adapterObservers.set(adapter, observers);
  }
  if (observers.size >= MAX_INPUT_OBSERVERS) return null;
  observers.add(observer);
  let active = true;
  return function cleanup() {
    if (!active) return;
    active = false;
    const current = adapterObservers.get(adapter);
    if (!current) return;
    current.delete(observer);
    if (current.size === 0) adapterObservers.delete(adapter);
  };
}

function bindAdapterInputEpoch(adapter) {
  let epoch = adapterEpochs.get(adapter);
  if (!epoch) {
    epoch = crypto.randomUUID();
    adapterEpochs.set(adapter, epoch);
  }
  return epoch;
}

// The one outbound input-frame builder: the legacy inline message (same data/inputSeq
// normalization) plus the adapter's own epoch. Callers control data/inputSeq; never the epoch.
function createOwnedInputFrame(adapter, data, inputSeq) {
  const frame = {
    type: 'input',
    sessionId: adapter.sessionId,
    data: String(data || ''),
    inputSeq: Number(inputSeq) || 0,
    inputEpoch: bindAdapterInputEpoch(adapter),
  };
  // Observers see THIS frame's exact values (a frozen copy, so an observer can never rewrite the frame
  // that is about to be posted). The wire shape and the returned frame are unchanged.
  notifyObservers(adapter, { kind: 'frame', frame: Object.freeze({ ...frame }) });
  return frame;
}

function dispatchOwnedInputAck(manager, sessionId, msg, origin) {
  if (!origin || manager.hosts.get(sessionId) !== origin || origin.closed || origin.ptyClosed) return;
  if (!msg || typeof msg !== 'object') return;
  // The receipt must name the epoch of the adapter that is routed AND live right now, and it
  // may only match an epoch an outbound frame already bound. A missing/forged/stale epoch grants no
  // attestation -- a frame with no epoch (an older host, a legacy caller) cannot confirm delivery.
  const boundEpoch = adapterEpochs.get(origin);
  if (!boundEpoch || !isValidInputEpoch(msg.inputEpoch) || msg.inputEpoch !== boundEpoch) return;
  const ack = Object.freeze({
    inputSeq: Number(msg.inputSeq) || 0,
    bytes: Number(msg.bytes) || 0,
    outcome: msg.outcome === 'written' ? 'written' : 'failed',
    code: msg.code ? String(msg.code) : undefined,
    ms: Number.isFinite(msg.ms) ? msg.ms : null,
  });
  // The optional legacy hook keeps its exact call shape and its containment. It is deliberately no
  // longer a PRECONDITION for the bounded observers below: a deployment with no `_onInputAck` still
  // gets the normalized ACK, and a throwing hook never suppresses it.
  if (typeof manager._onInputAck === 'function') {
    try {
      manager._onInputAck(sessionId, ack, origin);
    } catch {
      manager.logger?.warn?.('[session-host-pool] input ACK observer failed');
    }
  }
  notifyObservers(origin, { kind: 'ack', sessionId, ack });
}

module.exports = { createOwnedInputFrame, dispatchOwnedInputAck, observeOwnedInput, MAX_INPUT_OBSERVERS };

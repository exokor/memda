'use strict';

const crypto = require('node:crypto');

const MAX_PHASES = 256;

function normalizeClientMessageId(inputId) {
  return String(inputId || '').trim().replace(/^web:/, '');
}

function findRecentDurableInputPhase(session, inputId) {
  const clientMessageId = normalizeClientMessageId(inputId);
  return clientMessageId && session?._durableInputPhases instanceof Map
    ? (session._durableInputPhases.get(`web:${clientMessageId}`) || null)
    : null;
}

function textFingerprint(text) {
  const normalized = String(text || '').trim();
  return normalized ? crypto.createHash('sha256').update(normalized).digest('hex') : '';
}

function rememberDurableInputPhase(session, inputId, result, details = {}) {
  const cleanInputId = String(inputId || '').trim();
  if (!session || !cleanInputId) return null;
  if (!(session._durableInputPhases instanceof Map)) session._durableInputPhases = new Map();
  const previous = session._durableInputPhases.get(cleanInputId) || {};
  const phase = {
    ...previous,
    ...details,
    inputId: cleanInputId,
    result: String(result || previous.result || ''),
  };
  if (Object.prototype.hasOwnProperty.call(details, 'text')) {
    phase.textFingerprint = textFingerprint(details.text);
    delete phase.text;
  }
  session._durableInputPhases.delete(cleanInputId);
  session._durableInputPhases.set(cleanInputId, phase);
  while (session._durableInputPhases.size > MAX_PHASES) {
    session._durableInputPhases.delete(session._durableInputPhases.keys().next().value);
  }
  return phase;
}

function createDurableInputDispatchCoordinator() {
  const tails = new Map();

  function dispatch(options = {}) {
    const sessionId = String(options.sessionId || '');
    const clientMessageId = normalizeClientMessageId(options.clientMessageId);
    const durableInputId = clientMessageId ? `web:${clientMessageId}` : '';
    const previous = tails.get(sessionId) || Promise.resolve();
    const run = async () => {
      const session = options.getSession?.();
      let existingInput = findRecentDurableInputPhase(session, clientMessageId);
      if (!existingInput && typeof options.lookupPersistent === 'function') {
        try {
          existingInput = await options.lookupPersistent(durableInputId) || null;
        } catch (error) {
          options.onLookupError?.(error);
        }
      }
      const output = await options.deliver?.(existingInput, durableInputId);
      if (output?.durableInputPhase) {
        const details = typeof options.rememberDetails === 'function'
          ? options.rememberDetails()
          : (options.rememberDetails || {});
        rememberDurableInputPhase(
          options.getSession?.(),
          durableInputId,
          output.durableInputPhase,
          details,
        );
      }
      return output;
    };
    const task = previous.then(run, run);
    tails.set(sessionId, task);
    const cleanUp = () => {
      if (tails.get(sessionId) === task) tails.delete(sessionId);
    };
    task.then(cleanUp, cleanUp);
    return task;
  }

  return { dispatch };
}

function runInputSelfAdaptActions(options = {}) {
  const actions = Array.isArray(options.actions)
    ? options.actions.filter(action => typeof action === 'function')
    : [];
  if (!actions.length) return;
  const run = () => {
    for (const action of actions) action();
  };
  if (options.optimized === false) run();
  else (options.schedule || setImmediate)(run);
}

function findDeliveredInputByText(session, text) {
  const target = textFingerprint(text);
  if (!target || !(session?._durableInputPhases instanceof Map)) return null;
  const phases = Array.from(session._durableInputPhases.values());
  for (let index = phases.length - 1; index >= 0; index -= 1) {
    const phase = phases[index];
    if (phase?.result !== 'delivered') continue;
    if (!String(phase.inputId || '').startsWith('web:')) continue;
    if (phase.textFingerprint === target) return phase;
  }
  return null;
}

module.exports = {
  MAX_PHASES,
  createDurableInputDispatchCoordinator,
  findDeliveredInputByText,
  findRecentDurableInputPhase,
  rememberDurableInputPhase,
  runInputSelfAdaptActions,
  textFingerprint,
};

'use strict';

// Explicit main-process boundary for DB-owner mutations. This deliberately does
// not modify db.js exports: worker and boot code retain their synchronous local
// contract, while callers that import this module receive promises only after
// the server arms the owner worker.
const { isMainThread } = require('node:worker_threads');
const db = require('./db');

let request = null;
let onDetachedError = null;
let onCommitted = null;
let actionOptions = Object.freeze({});

function reportDetachedError(error, context, args) {
  if (onDetachedError) {
    try {
      onDetachedError(error, context, args);
      return;
    } catch (reportError) {
      console.error(`[db-owner-client] detached error reporter failed for ${context}:`, reportError);
    }
  }
  console.error(`[db-owner-client] detached error for ${context}:`, error);
}

function notifyCommitted(action, args, value) {
  if (!onCommitted) return;
  try {
    onCommitted(action, args, value);
  } catch (error) {
    reportDetachedError(error, `${action}:onCommitted`);
  }
}

function configureOwnerMutations(nextRequest, options = {}) {
  if (nextRequest != null && typeof nextRequest !== 'function') {
    throw new TypeError('owner mutation request must be a function');
  }
  request = nextRequest || null;
  onDetachedError = request && typeof options.onDetachedError === 'function'
    ? options.onDetachedError
    : null;
  onCommitted = request && typeof options.onCommitted === 'function'
    ? options.onCommitted
    : null;
  actionOptions = request && options.actionOptions && typeof options.actionOptions === 'object'
    ? options.actionOptions
    : Object.freeze({});
}

function isOwnerMutation(name) {
  return Object.prototype.hasOwnProperty.call(db.DB_OWNER_MUTATION_ACTIONS || {}, name);
}

function invokeOwnerMutation(name, args) {
  const value = db[name];
  if (typeof value !== 'function' || !isOwnerMutation(name)) return value(...args);
  if (!isMainThread || !request) return value(...args);
  let result = request(name, args, actionOptions[name]);
  if (result && typeof result.then === 'function') {
    result = Promise.resolve(result).then((committedValue) => {
      notifyCommitted(name, args, committedValue);
      return committedValue;
    });
    Promise.resolve(result).catch((error) => {
      reportDetachedError(error, name, args);
    });
  } else {
    notifyCommitted(name, args, result);
  }
  return result;
}

const rawDelegatePrefMirror = db.delegatePrefMirror;
const delegatePrefMirrorFacade = Object.freeze({
  fold: (input) => rawDelegatePrefMirror.fold(input),
  getLaunch: (ctmSessionId) => rawDelegatePrefMirror.getLaunch(ctmSessionId),
  upsertFromLadder: (...args) => invokeOwnerMutation('upsertDelegatePrefMirrorFromLadder', args),
  setLaunch: (input) => invokeOwnerMutation('setSessionSubagentPickLaunch', [input]),
  deleteOwnedLaunch: (input) => invokeOwnerMutation('deleteOwnedSessionSubagentPickLaunch', [input]),
});

module.exports = new Proxy({ configureOwnerMutations, raw: db }, {
  get(target, property) {
    if (property in target) return target[property];
    if (property === 'delegatePrefMirror') return delegatePrefMirrorFacade;
    const value = db[property];
    if (typeof property !== 'string' || typeof value !== 'function' || !isOwnerMutation(property)) return value;
    return (...args) => invokeOwnerMutation(property, args);
  },
});

'use strict';

const MAX_CLOSE_ALL_SESSIONS = 512;
const MAX_ID_LENGTH = 128;

function ownerError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function validId(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_ID_LENGTH
    && value.trim() === value;
}

function validGeneration(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validOwnerContext(auth) {
  return Boolean(auth)
    && typeof auth === 'object'
    && auth.authenticated === true
    && auth.isLoopback === false
    && auth.source === 'microsoft-owner-session'
    && auth.principal?.kind === 'owner'
    && validId(auth.ownerSessionId)
    && validGeneration(auth.ownerGeneration)
    && Number.isSafeInteger(auth.ownerExpiresAt)
    && auth.ownerExpiresAt > 0
    && Number.isSafeInteger(auth.ownerIdleExpiresAt)
    && auth.ownerIdleExpiresAt > 0
    && auth.ownerIdleExpiresAt <= auth.ownerExpiresAt;
}

function actionHasId(action) {
  if (!action || typeof action !== 'object') return false;
  const id = action.id ?? action.actionId;
  return validId(id);
}

function createOwnerAdmission({ validate, now = Date.now } = {}) {
  if (typeof validate !== 'function') throw new TypeError('validate must be a function');
  if (typeof now !== 'function') throw new TypeError('now must be a function');

  // Session records serialize only validation plus the synchronous dispatch
  // invocation. The dispatch result is observed outside that admission turn.
  const ownerStates = new Map();
  let globalEpoch = 0n;
  let disposed = false;

  function fenceAll() {
    globalEpoch += 1n;
    return globalEpoch;
  }

  function stateFor(sessionId) {
    let state = ownerStates.get(sessionId);
    if (!state) {
      state = {
        sessionId,
        closing: false,
        tail: Promise.resolve(),
        closePromise: null,
        pendingTurns: 0,
        closeSucceeded: false,
      };
      ownerStates.set(sessionId, state);
    }
    return state;
  }

  function maybePrune(state) {
    if (state.pendingTurns !== 0) return;
    if (state.closing && !state.closeSucceeded && !disposed) return;
    if (ownerStates.get(state.sessionId) === state) ownerStates.delete(state.sessionId);
  }

  function timeIsFresh(context) {
    let current;
    try {
      current = now();
    } catch {
      throw ownerError('owner_auth_unavailable');
    }
    if (!Number.isFinite(current)) throw ownerError('owner_auth_unavailable');
    return context.ownerExpiresAt > current && context.ownerIdleExpiresAt > current;
  }

  function makeClosePromise(state, invokeRevoke, arg) {
    let resolveClose;
    let rejectClose;
    const closePromise = new Promise((resolve, reject) => {
      resolveClose = resolve;
      rejectClose = reject;
    });
    state.closePromise = closePromise;

    let result;
    try {
      result = invokeRevoke(arg);
    } catch {
      rejectClose(ownerError('owner_auth_unavailable'));
      return closePromise;
    }
    Promise.resolve(result).then(
      (trustedResult) => {
        state.closeSucceeded = true;
        maybePrune(state);
        resolveClose(trustedResult);
      },
      () => rejectClose(ownerError('owner_auth_unavailable')),
    );
    return closePromise;
  }

  function run(auth, action, dispatch) {
    const admissionEpoch = globalEpoch;
    if (disposed) return Promise.reject(ownerError('owner_session_revoked'));
    if (!validOwnerContext(auth) || !actionHasId(action) || typeof dispatch !== 'function') {
      return Promise.reject(ownerError('owner_session_invalid'));
    }
    const existingState = ownerStates.get(auth.ownerSessionId);
    if (existingState?.closing) return Promise.reject(ownerError('owner_session_revoked'));

    try {
      if (!timeIsFresh(auth)) return Promise.reject(ownerError('owner_session_invalid'));
    } catch (error) {
      return Promise.reject(error);
    }

    const state = existingState || stateFor(auth.ownerSessionId);
    const previous = state.tail;
    let releaseTurn;
    let released = false;
    const turnBarrier = new Promise((resolve) => { releaseTurn = resolve; });
    state.pendingTurns += 1;
    const releaseAdmissionTurn = () => {
      if (released) return;
      released = true;
      state.pendingTurns -= 1;
      releaseTurn();
      maybePrune(state);
    };
    state.tail = previous.then(() => turnBarrier);

    const turn = previous.then(async () => {
      try {
        if (state.closing || admissionEpoch !== globalEpoch) throw ownerError('owner_session_revoked');

        let fresh;
        try {
          fresh = await validate(auth);
        } catch {
          throw ownerError('owner_auth_unavailable');
        }

        if (state.closing || admissionEpoch !== globalEpoch) throw ownerError('owner_session_revoked');
        if (!validOwnerContext(fresh)
          || fresh.ownerSessionId !== auth.ownerSessionId
          || fresh.ownerGeneration !== auth.ownerGeneration) {
          throw ownerError('owner_session_invalid');
        }
        if (!timeIsFresh(fresh)) throw ownerError('owner_session_invalid');

        // No await may occur between the final closing check and dispatch.
        if (state.closing || admissionEpoch !== globalEpoch) throw ownerError('owner_session_revoked');
        let result;
        try {
          result = dispatch(fresh, action);
        } finally {
          releaseAdmissionTurn();
        }
        return { result };
      } catch (error) {
        releaseAdmissionTurn();
        throw error;
      }
    });

    // Returning the result adopts an already-dispatched Promise only after the
    // admission barrier has been released, so long coding work cannot block a
    // later command's validation/dispatch turn.
    return turn.then(({ result }) => result);
  }

  function closeSession(sessionId, revoke) {
    if (!validId(sessionId)) return Promise.reject(ownerError('owner_session_invalid'));
    if (disposed) return Promise.reject(ownerError('owner_session_revoked'));
    const state = stateFor(sessionId);
    state.closing = true;
    if (state.closePromise) return state.closePromise;
    if (typeof revoke !== 'function') {
      return makeClosePromise(state, () => { throw ownerError('owner_auth_unavailable'); }, undefined);
    }
    return makeClosePromise(state, revoke, sessionId);
  }

  function closeAll(sessionIds, revoke) {
    if (!Array.isArray(sessionIds) || sessionIds.length > MAX_CLOSE_ALL_SESSIONS
      || Array.from(sessionIds).some((sessionId) => !validId(sessionId))) {
      return Promise.reject(ownerError('owner_session_invalid'));
    }
    if (disposed) return Promise.reject(ownerError('owner_session_revoked'));
    if (sessionIds.length === 0) return Promise.resolve(undefined);

    const uniqueIds = Array.from(new Set(sessionIds));
    const states = uniqueIds.map((sessionId) => stateFor(sessionId));
    if (typeof revoke !== 'function') {
      // Keep the supplied sessions closed even when the trusted revoker is
      // unavailable; uncertainty must never reopen a command boundary.
      const failedClose = Promise.reject(ownerError('owner_auth_unavailable'));
      for (const state of states) {
        state.closing = true;
        if (!state.closePromise) state.closePromise = failedClose;
      }
      return failedClose;
    }

    const newlyClosing = [];
    const newlyClosingStates = new Set();

    // Mark the complete batch synchronously before starting any revocation.
    for (let index = 0; index < states.length; index += 1) {
      const state = states[index];
      state.closing = true;
      if (!state.closePromise) {
        newlyClosing.push({ state, sessionId: uniqueIds[index] });
        newlyClosingStates.add(state);
      }
    }

    if (newlyClosing.length > 0) {
      let resolveBatch;
      let rejectBatch;
      const batchPromise = new Promise((resolve, reject) => {
        resolveBatch = resolve;
        rejectBatch = reject;
      });
      for (const { state } of newlyClosing) state.closePromise = batchPromise;

      let result;
      let revokeThrew = false;
      try {
        result = revoke(newlyClosing.map(({ sessionId }) => sessionId));
      } catch {
        rejectBatch(ownerError('owner_auth_unavailable'));
        revokeThrew = true;
      }
      if (!revokeThrew) {
        Promise.resolve(result).then(
          (trustedResult) => {
            for (const { state } of newlyClosing) {
              state.closeSucceeded = true;
              maybePrune(state);
            }
            resolveBatch(trustedResult);
          },
          () => rejectBatch(ownerError('owner_auth_unavailable')),
        );
      }

      const priorPromises = Array.from(new Set(states
        .filter((state) => !newlyClosingStates.has(state))
        .map((state) => state.closePromise)
        .filter(Boolean)));
      return priorPromises.length === 0
        ? batchPromise
        : Promise.all(priorPromises).then(() => batchPromise);
    }

    const closePromises = Array.from(new Set(states.map((state) => state.closePromise).filter(Boolean)));
    if (closePromises.length === 0) return Promise.resolve(undefined);
    if (closePromises.length === 1) return closePromises[0];
    return Promise.all(closePromises);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const state of ownerStates.values()) state.closing = true;
    ownerStates.clear();
  }

  return { run, closeSession, closeAll, fenceAll, dispose };
}

module.exports = { createOwnerAdmission };

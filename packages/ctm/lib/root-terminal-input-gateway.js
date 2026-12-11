'use strict';

const rootDeliveryRuntime = require('./root-delivery-runtime');

function createRootTerminalInputGateway(deps = {}) {
  const {
    decideRawTerminalInput,
    isSecondaryViewer,
    sessionOwnerDecision,
    emitOwnerMismatchDiagnostic,
    isLiveTerminalSession,
    remoteTerminalTarget,
    handleInput,
  } = deps;

  function serverRawTerminalInputFacts(session, ws, options = {}, message = {}) {
    const hasRootPermit = Object.prototype.hasOwnProperty.call(options, 'rootWritePermit');
    if (hasRootPermit) {
      const current = rootDeliveryRuntime.isRootDeliveryWriteCurrent(
        options.rootWritePermit, message?.id, session, message?.data,
      );
      if (current !== true) return {
        socketOpen: false, helloAccepted: false, routeAttached: false,
        ptyAlive: isLiveTerminalSession(session), readOnly: false,
      };
      const ownerDecision = sessionOwnerDecision(session?.id);
      if (ownerDecision && ownerDecision.ok !== true) emitOwnerMismatchDiagnostic(ownerDecision);
      return {
        socketOpen: true, helloAccepted: true, routeAttached: true,
        ptyAlive: isLiveTerminalSession(session), readOnly: false,
      };
    }
    const authenticatedRemote = options.authenticatedRemote === true;
    const remoteAuth = ws?.auth || ws?.ctmAuth || null;
    const remoteOwnership = authenticatedRemote ? sessionOwnerDecision(session?.id) : null;
    if (authenticatedRemote && remoteOwnership && remoteOwnership.ok !== true) {
      emitOwnerMismatchDiagnostic(remoteOwnership);
    }
    const readOnly = authenticatedRemote ? false : isSecondaryViewer(session, ws);
    return {
      socketOpen: authenticatedRemote ? !!remoteAuth : ws?.readyState === 1,
      helloAccepted: authenticatedRemote ? !!remoteAuth : ws?.terminalProtocolCompatible === true,
      routeAttached: authenticatedRemote
        ? !!session
        : !!session && Array.isArray(session.clients) && session.clients.includes(ws)
          && deps.isSubscribed(ws, session.id),
      ptyAlive: isLiveTerminalSession(session),
      readOnly,
    };
  }

  function serverRawTerminalInputDecision(session, ws, options = {}, message = {}) {
    return decideRawTerminalInput(serverRawTerminalInputFacts(session, ws, options, message));
  }

  function resolveSubmission(sessionId, options = {}, captureLegacyTarget) {
    const messageId = String(options.messageId || options.message_id || options.message?.id || '').trim();
    const messageType = options.messageType || options.message_type || options.message?.type || 'session.send_message';
    const source = options.source;
    if (!Object.prototype.hasOwnProperty.call(options, 'rootDeliveryPermit')) {
      const session = deps.getSession(sessionId);
      return { ok: true, canonical: false, session, target: captureLegacyTarget(session), messageId, messageType, source };
    }
    const permit = rootDeliveryRuntime.getRootDeliveryPermit(options.rootDeliveryPermit);
    const messageIdAliases = [];
    if (options.messageId !== undefined && options.messageId !== null) messageIdAliases.push(options.messageId);
    if (options.message_id !== undefined && options.message_id !== null) messageIdAliases.push(options.message_id);
    if (options.message && options.message.id !== undefined && options.message.id !== null) messageIdAliases.push(options.message.id);
    const messageTypeAliases = [];
    if (options.messageType !== undefined && options.messageType !== null) messageTypeAliases.push(options.messageType);
    if (options.message_type !== undefined && options.message_type !== null) messageTypeAliases.push(options.message_type);
    if (options.message && options.message.type !== undefined && options.message.type !== null) messageTypeAliases.push(options.message.type);
    const conflictingId = messageIdAliases.some(value => String(value || '').trim() !== permit?.parentReceiptId);
    const conflictingType = messageTypeAliases.some(value => value !== 'web.submit_prompt');
    if (!permit || permit.isCurrent() !== true || permit.sessionId !== sessionId
        || messageId !== permit.parentReceiptId || messageType !== 'web.submit_prompt'
        || conflictingId || conflictingType || typeof source !== 'string' || source !== permit.source
        || options.runtimeInputPreRecorded !== true
        || options.remoteSubmissionPreRecorded !== true) {
      return { ok: false, canonical: true, reason: 'root_permit_invalid' };
    }
    return { ok: true, canonical: true, session: permit.target.session, target: permit.target, permit,
      messageId, messageType, source };
  }

  async function writeRootInput({ permit, sessionId, payload, target, attempt, handleInput: inputHandler = handleInput }) {
    const writeHandle = rootDeliveryRuntime.beginRootDeliveryWrite(permit, payload);
    if (!writeHandle) return { ok: false, reason: 'root_job_unavailable' };
    let result;
    try {
      result = await remoteTerminalTarget.writeRemoteTerminalInput({
        handleInput: inputHandler,
        request: null,
        message: { id: sessionId, data: payload },
        isTerminalTargetCurrent: () => target.isExecutionCurrent(attempt)
          && rootDeliveryRuntime.isRootDeliveryWriteCurrent(writeHandle, sessionId, target.session, payload),
        isTerminalAttemptCurrent: attempt.ownsInitialSession,
        rootWritePermit: writeHandle,
      });
      return result;
    } finally {
      rootDeliveryRuntime.finishRootDeliveryWrite(writeHandle, result?.ok === true);
    }
  }

  return Object.freeze({ serverRawTerminalInputFacts, serverRawTerminalInputDecision, resolveSubmission, writeRootInput });
}

module.exports = { createRootTerminalInputGateway };

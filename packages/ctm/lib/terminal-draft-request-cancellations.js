'use strict';

const { draftRequestIdentity: identity, draftRequestKey, validateDraftRequestSessionId, hasDraftRequestCancellation, recordDraftRequestCancellation, replayDraftRequestCancellation } = require('./terminal-draft-cancellation-record');
const { cancelDraftRequestOnHandle } = require('./terminal-draft-delivery-ledger');

async function runLegacyDraftRequestCancellation(sessionId, requestId, { assertOwnerAsync, runLegacyDbAction, awaitDispatchDecision = false }) {
  await assertOwnerAsync(sessionId);
  const args = [sessionId, requestId];
  if (awaitDispatchDecision) args.push({ awaitDispatchDecision: true });
  return runLegacyDbAction('cancelTerminalDraftRequest', args);
}

function createLegacyDraftCancellationOperations({ getCoreDb, assertOwner, identity, withMutationLock, enqueueOwnerWrite, publicDraft }) {
  function hasTerminalDraftRequestCancellation(sessionId, requestId, dbHandle) {
    return hasDraftRequestCancellation(dbHandle || getCoreDb(), sessionId, requestId);
  }

  async function cancelTerminalDraftRequest(sessionId, requestId, options = {}) {
    validateDraftRequestSessionId(sessionId);
    const request = identity(requestId, 'Client request id');
    return withMutationLock(draftRequestKey(sessionId, request), async () => {
      return enqueueOwnerWrite('cancelTerminalDraftRequest', d => d.transaction(() => {
        assertOwner(sessionId);
        const nowMs = Date.now();
        const verdict = options.awaitDispatchDecision
          ? cancelDraftRequestOnHandle(d, { sessionId, requestId: request, nowMs })
          : recordDraftRequestCancellation(d, { sessionId, requestId: request, cancelledAtMs: nowMs });
        const draft = publicDraft(d.prepare(`SELECT * FROM terminal_draft_images
          WHERE session_id = ? AND client_request_id = ?`).get(String(sessionId), request));
        return options.awaitDispatchDecision ? { ...verdict, draft } : draft;
      }).immediate());
    });
  }

  return { hasTerminalDraftRequestCancellation, cancelTerminalDraftRequest };
}

function createDraftRequestCancellationOwner({ journal, lookupCancelledDraftRequest, assertDraftOwner, assertOpen, schedule }) {
  const pending = new Set();
  if (lookupCancelledDraftRequest !== undefined && typeof lookupCancelledDraftRequest !== 'function') {
    throw new TypeError('Cancellation lookup must be a function');
  }
  for (const entry of journal.pendingEntries()) {
    if (entry.kind !== 'terminal-draft-request-cancel') continue;
    const id = identity(entry.sessionId, entry.clientRequestId);
    pending.add(draftRequestKey(id.sessionId, id.requestId));
  }

  async function isCancelled(sessionId, requestId) {
    if (pending.has(draftRequestKey(sessionId, requestId))) return true;
    if (!lookupCancelledDraftRequest) return false;
    const result = await lookupCancelledDraftRequest(sessionId, requestId);
    if (typeof result !== 'boolean') throw new TypeError('Cancellation lookup must return Boolean');
    return result;
  }

  async function cancel(input) {
    assertOpen();
    const id = identity(input.sessionId, input.requestId);
    const ownerHostId = String(await assertDraftOwner(id.sessionId) || 'local');
    if (await isCancelled(id.sessionId, id.requestId)) return;
    await journal.append({ v: 1, kind: 'terminal-draft-request-cancel',
      sessionId: id.sessionId, clientRequestId: id.requestId, ownerHostId });
    pending.add(draftRequestKey(id.sessionId, id.requestId));
    schedule();
  }

  function onProjected(entry, projected) {
    if (entry.kind !== 'terminal-draft-request-cancel' || !lookupCancelledDraftRequest) return;
    if (projected?.cancelled === true || projected?.sessionEnded === true) {
      pending.delete(draftRequestKey(entry.sessionId, entry.clientRequestId));
    }
  }

  return { isCancelled, cancel, onProjected };
}

module.exports = { draftRequestKey, validateDraftRequestSessionId, hasDraftRequestCancellation, recordDraftRequestCancellation, replayDraftRequestCancellation,
  createDraftRequestCancellationOwner, createLegacyDraftCancellationOperations, runLegacyDraftRequestCancellation };

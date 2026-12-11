'use strict';

/*
 * The `runStoreMutation` action table, extracted verbatim from the db-owner dispatcher
 * (workers/db-owner-worker/parts/02-run-op.js) so that dispatcher stays under its own function-size
 * budget. This is a PURE mechanical move: the closed action switch, its four store modules, its
 * default-refusal error code and every return value are unchanged. The only edits are the module
 * require paths (now relative to lib/) and the `db` parameter name (the caller passes `S.db`, the
 * domain-routing handle; the raw handle is still resolved here with `db.getDb()`).
 */

function runStoreMutation(db, payload = {}) {
  const action = String(payload.action || '');
  const args = Array.isArray(payload.args) ? payload.args : [];
  const handle = db.getDb();
  const mobileAuth = require('./mobile-auth-store');
  const mobilePush = require('./mobile-push-store');
  const remoteRelay = require('./remote-relay-store');
  const feedback = require('./feedback-store');
  switch (action) {
    case 'mobileAuth.cancelDeviceClaim': return mobileAuth.cancelDeviceClaim(handle, ...args);
    case 'mobileAuth.cleanupExpiredDeviceClaims': return mobileAuth.cleanupExpiredDeviceClaims(handle, ...args);
    case 'mobileAuth.cleanupExpiredPairingRequests': return mobileAuth.cleanupExpiredPairingRequests(handle, ...args);
    case 'mobileAuth.cleanupExpiredWebAuthnChallenges': return mobileAuth.cleanupExpiredWebAuthnChallenges(handle, ...args);
    case 'mobileAuth.insertAudit': return mobileAuth.insertAudit(handle, ...args);
    case 'mobileAuth.createDeviceClaim': return mobileAuth.createDeviceClaim(handle, ...args);
    case 'mobileAuth.approvePairingRequest': return mobileAuth.approvePairingRequest(handle, ...args);
    case 'mobileAuth.createPairingRequest': return mobileAuth.createPairingRequest(handle, ...args);
    case 'mobileAuth.createStepUpSession': return mobileAuth.createStepUpSession(handle, ...args);
    case 'mobileAuth.ensurePairingRequestClaim': return mobileAuth.ensurePairingRequestClaim(handle, ...args);
    case 'mobileAuth.finishDeviceClaim': return mobileAuth.finishDeviceClaim(handle, ...args);
    case 'mobileAuth.registerWebAuthnCredential': return mobileAuth.registerWebAuthnCredential(handle, ...args);
    case 'mobileAuth.rejectPairingRequest': return mobileAuth.rejectPairingRequest(handle, ...args);
    case 'mobileAuth.recoverDeviceClaim': return mobileAuth.recoverDeviceClaim(handle, ...args);
    case 'mobileAuth.resolveDeviceToken': return mobileAuth.resolveDeviceToken(handle, ...args);
    case 'mobileAuth.revokeAllDeviceTokens': return mobileAuth.revokeAllDeviceTokens(handle, ...args);
    case 'mobileAuth.revokeDuplicateDeviceTokens': return mobileAuth.revokeDuplicateDeviceTokens(handle, ...args);
    case 'mobileAuth.revokeDeviceToken': return mobileAuth.revokeDeviceToken(handle, ...args);
    case 'mobileAuth.cleanupMobileAuthArtifacts': return mobileAuth.cleanupMobileAuthArtifacts(handle, ...args);
    case 'mobileAuth.saveWebAuthnChallenge': return mobileAuth.saveWebAuthnChallenge(handle, ...args);
    case 'mobileAuth.consumeWebAuthnChallenge': return mobileAuth.consumeWebAuthnChallenge(handle, ...args);
    case 'mobileAuth.updateCredentialCounter': return mobileAuth.updateCredentialCounter(handle, ...args);
    case 'mobileAuth.updateDeviceClaim': return mobileAuth.updateDeviceClaim(handle, ...args);
    case 'mobileAuth.updateDeviceClaimScopes': return mobileAuth.updateDeviceClaimScopes(handle, ...args);
    case 'mobileAuth.updateDeviceToken': return mobileAuth.updateDeviceToken(handle, ...args);
    // The desktop-browser pairing store + the desktop-token row's writer half (the desktop doors
    // used to run this SQL on the main-thread handle inside a request zone).
    case 'mobileAuth.createDesktopPairing': return mobileAuth.createDesktopPairing(handle, ...args);
    case 'mobileAuth.decideDesktopPairing': return mobileAuth.decideDesktopPairing(handle, ...args);
    case 'mobileAuth.pollDesktopPairing': return mobileAuth.pollDesktopPairing(handle, ...args);
    case 'mobileAuth.createDesktopDeviceToken': return mobileAuth.createDesktopDeviceToken(handle, ...args);
    case 'mobileAuth.importDesktopDeviceRow': return mobileAuth.importDesktopDeviceRow(handle, ...args);
    case 'mobileAuth.renewDesktopToken': return mobileAuth.renewDesktopToken(handle, ...args);
    // The owner's presence-key revoke
    // door — one UPDATE on the CORE owner, through the same bridge as the desktop-pairing writes.
    case 'mobileAuth.revokePresenceKeys': return mobileAuth.revokePresenceKeys(handle, ...args);
    case 'mobilePush.updatePushSettings': return mobilePush.updatePushSettings(handle, ...args);
    case 'mobilePush.upsertPushSubscription': return mobilePush.upsertPushSubscription(handle, ...args);
    case 'mobilePush.deletePushSubscription': return mobilePush.deletePushSubscription(handle, ...args);
    case 'mobilePush.recordPushSuccess': return mobilePush.recordPushSuccess(handle, ...args);
    case 'mobilePush.recordPushFailure': return mobilePush.recordPushFailure(handle, ...args);
    case 'mobilePush.claimNotification': return mobilePush.claimNotification(handle, ...args);
    case 'mobilePush.cleanupOldDedupe': return mobilePush.cleanupOldDedupe(handle, ...args);
    case 'remoteRelay.insertAudit': return remoteRelay.insertAudit(handle, ...args);
    case 'remoteRelay.buildRemoteStatus': return remoteRelay.buildRemoteStatus(handle, ...args);
    case 'remoteRelay.getOrCreateInstance': return remoteRelay.getOrCreateInstance(handle, ...args);
    case 'remoteRelay.markConnected': return remoteRelay.markConnected(handle, ...args);
    case 'remoteRelay.reserveRemoteCommand': return remoteRelay.reserveRemoteCommand(handle, ...args); case 'remoteRelay.completeRemoteCommand': return remoteRelay.completeRemoteCommand(handle, ...args);
    case 'remoteRelay.markRemoteCommandUnknown': return remoteRelay.markRemoteCommandUnknown(handle, ...args);
    case 'remoteRelay.storeIdempotentResult': return remoteRelay.storeIdempotentResult(handle, ...args);
    case 'remoteRelay.updateInstance': return remoteRelay.updateInstance(handle, ...args);
    case 'remoteRelay.bumpSubmissionAttempt': return remoteRelay.bumpSubmissionAttempt(handle, ...args);
    case 'remoteRelay.updateRemoteSubmission': return remoteRelay.updateRemoteSubmission(handle, ...args);
    case 'remoteRelay.upsertRemoteSubmission': return remoteRelay.upsertRemoteSubmission(handle, ...args);
    case 'feedback.createFeedbackDraft': return feedback.createFeedbackDraft(handle, ...args);
    case 'feedback.updateFeedback': return feedback.updateFeedback(handle, ...args);
    case 'feedback.addAttachment': return feedback.addAttachment(handle, ...args);
    case 'feedback.removeAttachment': return feedback.removeAttachment(handle, ...args);
    case 'feedback.refreshContextItems': return feedback.refreshContextItems(handle, ...args);
    case 'feedback.updateContextItems': return feedback.updateContextItems(handle, ...args);
    case 'feedback.triageFeedback': return feedback.triageFeedback(handle, ...args);
    case 'feedback.appendClarification': return feedback.appendClarification(handle, ...args);
    case 'feedback.submitFeedback': return feedback.submitFeedback(handle, ...args);
    case 'feedback.markMemdaResult': return feedback.markMemdaResult(handle, ...args);
    case 'feedback.markRemoteResult': return feedback.markRemoteResult(handle, ...args);
    default: {
      const error = new Error(`Unknown store mutation action: ${action}`);
      error.code = 'CTM_DB_OWNER_STORE_MUTATION_NOT_ALLOWED';
      throw error;
    }
  }
}

module.exports = { runStoreMutation };

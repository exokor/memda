'use strict';

// (armReactivateUnpaintedTimeout, the ack-stall heal ladder's own 'reactivate' rung timeout, was
// deleted by the delivery-path reset along with the ladder itself.)

// A server-budgeted heal (the attachment reconciler's authority-report dispatch, see
// lib/attachment-reconciler-wiring.js) requests one generic StateSync keyframe.
function postAckStallHealKeyframe(deps = {}) {
  const {
    postMessageFn,
    sessionId,
    clientId = '',
    socketGeneration = 0,
    attempt = 1,
    reportErrorFn = () => {},
  } = deps;

  try {
    postMessageFn({
      type: 'keyframe-req',
      sessionId,
      clientId,
      socketGeneration,
      serverHealAttempt: Math.max(1, Number(attempt) || 1),
    });
    return true;
  } catch (error) {
    reportErrorFn(error);
    return false;
  }
}

module.exports = { postAckStallHealKeyframe };

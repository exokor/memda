// Phone delivery status copy.
//
// ONE pure copy table: (stage, target) -> sentence. Every phone send/queue/delivery status site in
// public/m/app.js calls this module and holds no sentence literal of its own, so the wording can
// be swapped in one place and pinned in node (tests/delivery-status-copy.test.js).
//
// Rules this module enforces:
//   Name the session's machine — never the page's host for a box session, never a literal machine word;
//   Name only the stage observed — "Delivered to X" is a delivered stage only, "accepted" is accepted_row only,
//       "Reached {hub} (hub)" is hub_forwarding only (the hub's own forwarded-unreachable 503), and the
//       in-flight wording never claims delivery;
//   No guessing — an unknown name falls back to the no-name form ("Delivered · waiting…"), never a
//       literal machine word.
//
// Classic script: public/m/index.html loads it before /m/app.js, public/m/sw.js precaches it. Exposes
// window.CTMDeliveryStatusCopy; module.exports for the node tests. Pure: no DOM, no app state.

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMDeliveryStatusCopy = api;
})(typeof window !== 'undefined' ? window : globalThis, function createDeliveryStatusCopyModule() {
  'use strict';

  // Every stage the phone can tell apart. action_done / approval_outcome take opts.variant.
  const STAGES = Object.freeze([
    'offline', 'queued', 'sending', 'sending_short', 'retrying', 'hub_forwarding', 'delivered_pending',
    'delivered_unconfirmed', 'accepted_row', 'sent', 'waiting_machine', 'queue_empty', 'respond_on',
    'input_required', 'action_done', 'approval_outcome',
  ]);

  function name(target) { return String((target && target.box) || '').trim(); }
  function hub(target) { return String((target && target.hub) || '').trim(); }
  function isLocal(target) { return !!(target && target.local); }

  // A PROGRAM LANE's approval refusal is
  // its EM's business, never the owner's. The phone shows this sentence instead of sending them to the
  // session's terminal. Selected from the outcome payload's optional `program_lane: true` field, which
  // the server must stamp (this file is a client; restart-gated — public/ is a boot snapshot).
  const PROGRAM_LANE_APPROVAL = "This lane's EM answers it; it is waiting in the EM's session.";
  function isProgramLane(opts) { return !!(opts && opts.program_lane === true); }

  /** @param {string} stage one of STAGES @param {{box?:string,hub?:string,local?:boolean}} target
   *  @param {{variant?:string,program_lane?:boolean}} [opts] @returns {string} the sentence;
   *  '' for an unknown stage */
  function line(stage, target, opts) {
    const variant = String((opts && opts.variant) || '');
    const box = name(target);
    switch (String(stage || '')) {
      case 'offline':
        return 'Waiting for this phone to come online before sending.';
      case 'queued':
        return 'Queued on this phone. CTM will send it in the background.';
      case 'sending':
        if (!box) return 'Sending…';
        // The hub name appears only while in flight, and only for a box session (nothing is stored
        // between hub and box, so "through <hub>" claims exactly the moment the phone is waiting on it).
        return (!isLocal(target) && hub(target)) ? `Sending to ${box} through ${hub(target)}…` : `Sending to ${box}…`;
      case 'sending_short':
        return box ? `Sending to ${box}` : 'Sending';
      case 'retrying':
        return box ? `Retrying delivery to ${box}.` : 'Retrying delivery.';
      case 'hub_forwarding': {
        // The hub answered the phone's POST
        // with its OWN forwarded-unreachable 503 (lib/phone-owner-route.js _unreachablePayload) — the hub
        // was reached and the box has not confirmed. A LOCAL session never gets that answer, so it degrades
        // to the in-flight line instead of claiming a hub hop that does not exist.
        if (isLocal(target)) return line('sending', target, opts);
        const boxName = name(target);
        const hubName = hub(target);
        if (boxName && hubName) return `Reached ${hubName} (hub) · forwarding to ${boxName}…`;
        if (boxName) return `Reached the hub · forwarding to ${boxName}…`;
        if (hubName) return `Reached ${hubName} (hub) · forwarding…`;
        return 'Reached the hub · forwarding…';
      }
      case 'delivered_pending':
        return box
          ? `Delivered to ${box} · waiting for the agent to accept it…`
          : 'Delivered · waiting for the agent to accept it…';
      case 'delivered_unconfirmed':
        return box
          ? `Delivered to ${box}, but CTM could not confirm the agent accepted it.`
          : 'Delivered, but CTM could not confirm the agent accepted it.';
      case 'accepted_row':
        return 'The agent accepted this phone reply. Waiting for the session transcript to include it.';
      case 'sent':
        return box ? `Sent to ${box}.` : 'Sent.';
      case 'waiting_machine':
        if (variant === 'sent') return box ? `Sent. Waiting for ${box}…` : 'Sent. Waiting for the session…';
        if (variant === 'still') return box ? `Still waiting for ${box}` : 'Still waiting for the session';
        if (variant === 'already_submitted') {
          return box
            ? `Current terminal input was already submitted. Waiting for ${box}…`
            : 'Current terminal input was already submitted. Waiting for the session…';
        }
        return box ? `…Waiting for ${box}…` : '…Waiting for the session…';
      case 'queue_empty':
        return 'No phone-only sends are waiting.';
      case 'respond_on':
        return box ? `Tap an option to respond on ${box}.` : 'Tap an option to respond.';
      case 'input_required':
        return box ? `Input required on ${box}` : 'Input required';
      case 'action_done':
        if (variant === 'nav_prev') return box ? `Moved back a question on ${box}.` : 'Moved back a question.';
        if (variant === 'nav_next') return box ? `Moved forward a question on ${box}.` : 'Moved forward a question.';
        if (variant === 'approved') return box ? `Approved on ${box}.` : 'Approved.';
        if (variant === 'denied') return box ? `Denied on ${box}.` : 'Denied.';
        if (variant === 'esc') return box ? `Esc sent to ${box}.` : 'Esc sent.';
        return '';
      case 'approval_outcome':
        if (variant === 'superseded') {
          return box
            ? `This request changed on ${box}. The current one is shown.`
            : 'This request changed in the session. The current one is shown.';
        }
        if (variant === 'conflict') return box ? `Already answered on ${box}.` : 'Already answered.';
        if (variant === 'invalid') {
          if (isProgramLane(opts)) return PROGRAM_LANE_APPROVAL;
          return box
            ? `This request can't be answered from the phone. Open it on ${box}.`
            : "This request can't be answered from the phone. Open the session to answer it.";
        }
        if (variant === 'unverified') {
          return box
            ? `${box} couldn't confirm the answer landed. Check the session.`
            : "CTM couldn't confirm the answer landed. Check the session.";
        }
        if (variant === 'terminal_only') {
          if (isProgramLane(opts)) return PROGRAM_LANE_APPROVAL;
          return box
            ? `This approval must be answered in the terminal on ${box}.`
            : 'This approval must be answered in the session.';
        }
        return '';
      default:
        return '';
    }
  }

  return { STAGES, line };
});

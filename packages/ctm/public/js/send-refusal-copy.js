//@provides: CTMSendRefusalCopy
//
// The send-refusal copy table. The three
// sentences were moved VERBATIM out of the phone's `remoteSendErrorMessage`
// (public/m/app.js:12155-12157), so the phone and the desktop Conv composer show the SAME sentence for
// the same refusal code and there is exactly one copy of each in the tree.
//
// Dual-mode exactly like public/m/send-outcome.js: a browser global for the phone shell and the desktop
// shell (`public/m/index.html` and `public/index.html` both load it — the phone change is a pure
// extraction) and `module.exports` for the Node tests.
//
//   CTMSendRefusalCopy.line(code: string, opts?: { message?: string }): string
//     known code               -> the phone's own sentence for it
//     unknown code + message   -> the server's message, unchanged
//     unknown code, no message -> 'Not sent — <code>.'
//
// The caller still owns the DECISION to consult this table: m/app.js keeps its own
// `/session_busy/.test(code)` guards (the server may answer a decorated code) and each one asks this
// module for the canonical code it already proved, so the phone's rendered text is byte-identical.
(function attachSendRefusalCopy(root) {
  'use strict';

  // VERBATIM from public/m/app.js's remoteSendErrorMessage — one entry per `/code/.test(code)` branch.
  // This table is the PHONE's own sentences and is asserted to carry EXACTLY those codes (a code the
  // phone never renders inline does not belong here), so a new refusal the phone has no branch for goes
  // in COMPOSER_COPY below instead.
  const COPY = Object.freeze({
    session_busy: 'The agent is still working. This reply will stay queued and retry automatically.',
    session_input_in_flight: 'Another phone reply is already being delivered. This reply will retry automatically.',
    session_waiting_for_approval: 'This session is waiting for an approval or choice. Respond to that prompt before sending a new message.',
  });

  // Refusals the desktop Conv composer renders but the phone has no inline branch for. Consulted FIRST
  // by `line`, and for these codes a caller-supplied server message WINS over the canned sentence: the
  // server names the specific image and why CTM could not place it, which is more useful than the
  // generic line. Kept beside COPY rather than inside it so the phone-parity table above stays exactly
  // the phone's own three sentences.
  const COMPOSER_COPY = Object.freeze({
    image_undeliverable: 'An image could not be sent, so nothing was sent. Attach it again and resend.',
  });

  /**
   * The one sentence for a send refusal. `opts.message` is the server's own message, preferred for a
   * COMPOSER_COPY code and used verbatim for a code this module does not know at all; with neither, the
   * code itself is named so the owner sees what was refused rather than a bare generic failure.
   */
  function line(code, opts) {
    const key = code == null ? '' : String(code);
    const message = opts && opts.message;
    if (Object.prototype.hasOwnProperty.call(COMPOSER_COPY, key)) return message ? String(message) : COMPOSER_COPY[key];
    if (Object.prototype.hasOwnProperty.call(COPY, key)) return COPY[key];
    if (message) return String(message);
    return 'Not sent — ' + key + '.';
  }

  const api = Object.freeze({ COPY, COMPOSER_COPY, line });
  root.CTMSendRefusalCopy = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);

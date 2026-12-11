'use strict';

// Test-only receipt hooks for runtime-16.js's _sendStateSyncFrameReceipt, extracted into their
// own module rather than inlined there because runtime-16.js sits at its file-size ceiling
// (lint/file-size-baseline.json). Gated behind the
// same window.__CTM_RENDER_TEST__ marker the render-test harness already stamps (never true
// against the primary): window.__ctmStateSyncReceipts records every receipt actually sent as
// {id, seq, disposition, at}, capped at 5,000 oldest-dropped; window.__ctmStateSyncReceiptGate
// (disposition), if a function, can veto sending one receipt by returning false -- used by
// tests that suppress a receipt to prove it surfaces as a server-side stall, never a silently
// healed gap.
(function (root, factory) {
  if (typeof module !== 'undefined' && module.exports) module.exports = factory();
  else root.CTMStateSyncReceiptTestHook = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  // Returns true if the caller should proceed to actually send the receipt, false if the test
  // hook vetoed it. A no-op (always true, no recording) when the render-test marker is absent.
  function recordAndGate(root, msg, disposition) {
    if (!root || root.__CTM_RENDER_TEST__ !== true) return true;
    var gate = root.__ctmStateSyncReceiptGate;
    var allowed = true;
    if (typeof gate === 'function') {
      try { allowed = gate(disposition) !== false; } catch (_) { allowed = true; }
    }
    if (!allowed) return false;
    var receipts = root.__ctmStateSyncReceipts || (root.__ctmStateSyncReceipts = []);
    receipts.push({ id: msg.id, seq: Number(msg.seq || 0), disposition: disposition, at: Date.now() });
    if (receipts.length > 5000) receipts.splice(0, receipts.length - 5000);
    return true;
  }
  return { recordAndGate: recordAndGate };
});

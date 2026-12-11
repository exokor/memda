'use strict';

// Client mirror of protocol/messages.js.
//
// The GENERATED block below MUST be byte-identical to the one in
// protocol/messages.js (see tests/protocol-mirror-drift.test.js) — both are
// written by bin/generate-protocol-table.js from the same source
// (protocol/message-table.json). Do not hand-edit the GENERATED block.
//
// This module adds the CLIENT-side half of the envelope contract:
//   - decodeAndValidate(msg): warn-mode for every registered type (one
//     throttled console.warn per type per session + a counter for tests).
//   - GapLatch: env.serial gap detection per session, with a 5s single-episode
//     resync latch so a burst of gapped messages triggers
//     exactly one resync request, not one per message.
//
// Frames are exempt (no env) and keep their own existing seq/keyframe resync
// loop untouched — this module never touches frame/terminal-dirty traffic.
// Function-size ratchet (docs/contributing/function-size.md): the GENERATED
// MESSAGE_TABLE below is a FILE-TOP-LEVEL declaration, outside every function,
// so its ~1,000 lines never count toward protocolFactory's own-lines budget
// (before this it sat inside the factory and pushed it past its ceiling). It is
// a plain script/module-scope `const` -- the same top-level form
// protocol/messages-table.js uses -- NOT a property of `window`: this file's
// only global stays `CtmProtocol`, and the UMD wrapper hands the table to the
// factory as parameters. bin/generate-protocol-table.js asserts the block stays
// outside the factory, so a regeneration cannot move it back in.
/* GENERATED:BEGIN -- run `node bin/generate-protocol-table.js` to regenerate; do not hand-edit */
const MESSAGE_TABLE = {
  "ack": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "agent-linked": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "analysis-done": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "analysis-progress": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "approval-attention": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "approval-decision": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "approval-refinement-warning": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "approval-resolution-result": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "approval-resolve": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "approver-state": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "assistant": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "attach": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "attach-image": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "attach-image-reference": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "authority-verdict": {
    "direction": "s2c",
    "family": "geometry",
    "envelope": "required"
  },
  "authority-verdict-ack": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "auto-approval": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "client-diag": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "client-error-rollup": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "client-info": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "client-socket-report": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "client-theme-report": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "client-update-available": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "conversation-content-generation": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "conversation-updated": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "create": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "create-accepted": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "created": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "cwd-conflict": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "data-changed": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "delegate-pref-changed": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "detach": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "error": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "exit": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "files-changed": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "flow": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "frame": {
    "direction": "s2c",
    "family": "frame",
    "envelope": "exempt"
  },
  "frame-receipt": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "frame-superseded": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "frame-v2": {
    "direction": "s2c",
    "family": "frame",
    "envelope": "exempt"
  },
  "heartbeat": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "hello": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "host-dead": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "hub-bridge-hello": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "hub-bridge-response": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "image-deliver-now": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "input": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "input-dropped": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "interrupt-session": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "keyframe-nack": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "keyframe-refused": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "keyframe-req": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "keyframe-request-status": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "kill": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "lead-model-request": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "lifecycle-draft": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "lifecycle-pressure": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "list": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "model-alert": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "model-change": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "model-change-result": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "nack": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "output": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "owner-presence": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "park": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "pin": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "ping": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "presence-beat": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "prewarm": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "queue-state": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "reconcile": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "recovered-prompt-rescue": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "recovered-prompt-revalidate-result": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "reflow": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "relay-link-state": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "rename": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "renamed": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "request-error": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "resize": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "restarting": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "restore-applied": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "resume-blocked": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "resume-input-echo": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "resume-input-ready": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "resume-input-receipt": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "resume-prompt-result": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "resume-prompt-select": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "resume-retry": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "resume-retry-noop": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "resume-state": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "revalidate-recovered-prompt": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "review-projects-updated": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "screen-probe-request": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "screenshot-captured": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "screenshot-failed": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "secondary-snapshot-retry": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "serialize": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "server-ready": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "server-restarting": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "session-activity": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "session-badge": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "session-image-refs-updated": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "session-interrupt-result": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "session-inventory": {
    "direction": "c2s",
    "family": "frame",
    "envelope": "exempt"
  },
  "session-lifecycle-result": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "session-parked": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "session-parking": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "session-restore-deferred": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "session-restore-failed": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "session-restore-started": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "session-resumed": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "session-status": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "session-surface-preference": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "session-wake-blocked": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "session-wake-ready": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "session-waking": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "session.needsSetup": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "session.sessionToken": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "session.status": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "sessions": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "sessions-changed": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "sessions-delta": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "snapshot": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "state-sync-client-fault": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "state-sync-client-rejected": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "stream-error": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "stream-event": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "stream-init": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "stream-resync": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "stream-status": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "submit-prompt": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "submit-prompt-status": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "subscribe-stream": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "subscribe-terminal-tail": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "summary": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "surface-digest-probe": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "terminal-bootstrap": {
    "direction": "c2s",
    "family": "frame",
    "envelope": "exempt"
  },
  "terminal-bootstrap-ack": {
    "direction": "c2s",
    "family": "frame",
    "envelope": "exempt"
  },
  "terminal-bootstrap-failed": {
    "direction": "s2c",
    "family": "frame",
    "envelope": "exempt"
  },
  "terminal-bootstrap-flush-complete": {
    "direction": "s2c",
    "family": "frame",
    "envelope": "exempt"
  },
  "terminal-bootstrap-ready": {
    "direction": "s2c",
    "family": "frame",
    "envelope": "exempt"
  },
  "terminal-bootstrap-result": {
    "direction": "s2c",
    "family": "frame",
    "envelope": "exempt"
  },
  "terminal-dirty": {
    "direction": "s2c",
    "family": "frame",
    "envelope": "exempt"
  },
  "terminal-frame-delivery-degraded": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "terminal-geometry-claim-ack-v2": {
    "direction": "s2c",
    "family": "geometry",
    "envelope": "required"
  },
  "terminal-geometry-claim-v2": {
    "direction": "c2s",
    "family": "geometry",
    "envelope": "required"
  },
  "terminal-geometry-fenced": {
    "direction": "s2c",
    "family": "geometry",
    "envelope": "required"
  },
  "terminal-geometry-owner-revoked": {
    "direction": "s2c",
    "family": "geometry",
    "envelope": "required"
  },
  "terminal-image-attach-result": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "terminal-image-draft-state": {
    "direction": "s2c",
    "family": "draft",
    "envelope": "required"
  },
  "terminal-protocol-incompatible": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "terminal-route-rebootstrap": {
    "direction": "s2c",
    "family": "frame",
    "envelope": "exempt"
  },
  "terminal-tail": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "terminal.capture": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "toast": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "tool_result": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "transport-origin-rotated": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "tui-mode": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "ui-prefs-changed": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "unsubscribe-stream": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "unsubscribe-terminal-tail": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "update-available": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "update-session-cwd": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "user": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "view": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "viewer-role": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "waiting-for-input": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "wake": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "wake-manifest": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "wake-resync": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "wake-tui-painted": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "memda-cancel": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "memda-cancel-ack": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "memda-error": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "memda-history": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "memda-history-repair-metrics": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "memda-history-reproject": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "memda-history-reproject-result": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "memda-history-request": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "memda-message": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "memda-model": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "memda-permission-ack": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "memda-permission-response": {
    "direction": "c2s",
    "family": "general",
    "envelope": "required"
  },
  "memda-progress": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "memda-repair-cleared": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "memda-repair-needed": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "memda-response": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "memda-resume-context-downgraded": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "memda-transcript-append": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "memda-turn-terminal": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "memda-user": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "warning": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "work-state": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "worker-error": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "worktree-active-sync": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "worktree-finish-gate": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "worktree-unmerged-warning": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  },
  "write-stall": {
    "direction": "s2c",
    "family": "general",
    "envelope": "required"
  }
};
const MESSAGE_TABLE_VERSION = 1;
/* GENERATED:END */

(function initProtocol(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(MESSAGE_TABLE, MESSAGE_TABLE_VERSION);
  } else {
    root.CtmProtocol = factory(MESSAGE_TABLE, MESSAGE_TABLE_VERSION);
  }
}(typeof self !== 'undefined' ? self : this, function protocolFactory(MESSAGE_TABLE, MESSAGE_TABLE_VERSION) {

// The CLIENT half of the envelope contract: type
// lookup, envelope validation and the per-session gap decoder. Built as one
// helper from the top-level generated table the factory is handed, so the
// factory body is just this single call. Mechanical move only -- behaviour,
// ordering, wire text and the returned API are unchanged.
function buildClientProtocol(MESSAGE_TABLE, MESSAGE_TABLE_VERSION) {
  const ENVELOPE_VERSION = 1;
  const GAP_EPISODE_LATCH_MS = 5000;

  function lookupType(type) {
    return MESSAGE_TABLE[String(type || '')] || null;
  }

  function isExempt(type) {
    const entry = lookupType(type);
    return !!entry && entry.envelope === 'exempt';
  }

  function familyOf(type) {
    const entry = lookupType(type);
    return entry ? entry.family : 'general';
  }

  function validateEnvelope(msg) {
    const type = msg && msg.type;
    const mode = 'warn';
    if (isExempt(type)) return { ok: true, mode, reason: 'exempt' };
    if (!msg || typeof msg !== 'object') return { ok: false, mode, reason: 'not-an-object' };
    const env = msg.env;
    if (!env || typeof env !== 'object') return { ok: false, mode, reason: 'missing-env' };
    if (env.v !== ENVELOPE_VERSION) return { ok: false, mode, reason: 'bad-version' };
    if (!Number.isFinite(Number(env.serial))) return { ok: false, mode, reason: 'bad-serial' };
    return { ok: true, mode, reason: 'ok' };
  }

  // One counter object per decoder instance -- tests construct a fresh
  // ProtocolDecoder() per case rather than sharing module-level state.
  function createProtocolDecoder(options = {}) {
    const warnFn = typeof options.warn === 'function' ? options.warn : (() => {});
    const now = typeof options.now === 'function' ? options.now : () => Date.now();
    const warnedTypesBySession = new Map(); // sessionId -> Set(type) -- one throttled warn per type per session
    const lastSerialBySession = new Map(); // sessionId -> last-seen env.serial
    const gapEpisodeUntilBySession = new Map(); // sessionId -> ms timestamp the current gap episode's latch expires
    const counters = {
      validated: 0,
      warned: 0,
      gapsDetected: 0,
      resyncsRequested: 0,
    };

    function warnOnce(sessionId, type, reason) {
      const key = String(sessionId || '');
      let set = warnedTypesBySession.get(key);
      if (!set) { set = new Set(); warnedTypesBySession.set(key, set); }
      if (set.has(type)) return;
      set.add(type);
      counters.warned += 1;
      warnFn(`[protocol] envelope warn: type=${type} session=${key || '-'} reason=${reason}`);
    }

    // Returns { accept: boolean, gap: boolean }. Malformed envelopes are warned
    // and accepted. gap=true means a serial gap was detected on this session's stream (frames excluded
    // — this decoder is never called for frame/terminal-dirty traffic).
    function decodeAndValidate(msg, sessionId) {
      counters.validated += 1;
      const result = validateEnvelope(msg);
      const type = msg && msg.type;
      if (!result.ok) {
        warnOnce(sessionId, type, result.reason);
        return { accept: true, gap: false, validation: result };
      }
      if (isExempt(type)) return { accept: true, gap: false, validation: result };
      const serial = Number(msg.env.serial);
      const key = String(sessionId || '');
      const last = lastSerialBySession.get(key);
      let gap = false;
      if (last !== undefined && serial > last + 1) gap = true;
      if (last === undefined || serial > last) lastSerialBySession.set(key, serial);
      if (gap) counters.gapsDetected += 1;
      return { accept: true, gap, validation: result };
    }

    // Single-episode 5s latch: the first gap for a session
    // opens an episode and returns true (caller should request ONE resync); any
    // further gap on that session within GAP_EPISODE_LATCH_MS returns false.
    function shouldRequestResync(sessionId) {
      const key = String(sessionId || '');
      const t = now();
      const until = gapEpisodeUntilBySession.get(key) || 0;
      if (t < until) return false;
      gapEpisodeUntilBySession.set(key, t + GAP_EPISODE_LATCH_MS);
      counters.resyncsRequested += 1;
      return true;
    }

    function resetSession(sessionId) {
      const key = String(sessionId || '');
      lastSerialBySession.delete(key);
      gapEpisodeUntilBySession.delete(key);
      warnedTypesBySession.delete(key);
    }

    return { decodeAndValidate, shouldRequestResync, resetSession, counters };
  }

  return {
    MESSAGE_TABLE,
    MESSAGE_TABLE_VERSION,
    ENVELOPE_VERSION,
    GAP_EPISODE_LATCH_MS,
    lookupType,
    isExempt,
    familyOf,
    validateEnvelope,
    createProtocolDecoder,
  };
}

return buildClientProtocol(MESSAGE_TABLE, MESSAGE_TABLE_VERSION);
}));

(function () {
  'use strict';
  // Terminal queue send planner — shared by client (public/index.html manual-send
  // branch) and server (server.js queue-engine PTY sendFn) so both sides deliver
  // an identical byte sequence for the same queue item.
  //
  // ROOT CAUSE this exists to fix: sending a queue item that mixes text and image
  // attachments used to splice bracketed-paste image payloads INLINE into the raw
  // prompt text and deliver it all as ONE PTY write. Codex's composer discards its
  // pending paste-burst buffer (everything typed since the last newline) whenever a
  // bracketed Paste event lands mid-line — so every line containing an image label
  // lost all the text before it. Claude Code didn't lose text, but hoisted every
  // image chip to the front of the message, losing inline position.
  //
  // Fix: never splice. Plan the item as a SEQUENCE of discrete bracketed-paste
  // writes — one per text run, one per image path — with a settle gap after each
  // write. The composer then holds the full text with images inline, in order.
  //
  // This module is pure and provider-agnostic: it does not decide WHETHER a given
  // session/agent should get path-paste substitution (callers gate that on agent
  // type), only HOW to sequence it once a caller has decided to.

  var TEXT_PASTE_HOLD_MS = 250;   // settle gap after a plain text paste
  var IMAGE_PASTE_HOLD_MS = 1200; // image-attach registration hold; mirrors
                                  // TERMINAL_PROVIDER_IMAGE_SUBMIT_HOLD_MS (index.html)

  function _escapeRegExp(value) {
    return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  var Transport = typeof window !== 'undefined'
    ? window.TerminalImageTransport
    : require('./terminal-image-transport');

  function _pushTextStep(steps, text) {
    if (text === '' || text === undefined || text === null) return; // skip empty segments
    steps.push({ type: 'paste', data: Transport.bracketedPastePayload(text), holdMs: TEXT_PASTE_HOLD_MS });
  }

  // "absolute in THIS flavor". The client's one copy of the path rules is
  // public/js/core/fs-path.js (a classic-script global `globalThis.CtmFsPath`, or this require under
  // Node), resolved lazily at CALL time so a page that has not loaded it yet still plans. With no
  // rules module at all the pre-change posix test (`/`-prefixed) is kept, so no caller that omits a
  // flavor can change its bytes.
  function _isAbsoluteForFlavor(value, flavor) {
    var rules = null;
    try {
      if (typeof globalThis !== 'undefined' && globalThis.CtmFsPath) rules = globalThis.CtmFsPath;
      else if (typeof require === 'function') rules = require('./core/fs-path');
    } catch (_) { /* expected: the path-rules module is unavailable here — fall back to the posix test */ }
    if (rules && typeof rules.isAbsolutePath === 'function') return !!rules.isAbsolutePath(value, flavor);
    return String(value).charAt(0) === '/';
  }

  // buildTerminalQueuePlan({ text, images, includeEnter }) -> { steps, substituted }
  //   steps: ordered [{ type: 'paste'|'enter', data, holdMs }]. The executor writes
  //     `data` then sleeps `holdMs` before the next step.
  //   substituted: true iff at least one image path paste was planned (callers use
  //     this the same way they used the old "textToSend !== displayText" check).
  function buildTerminalQueuePlan(opts) {
    opts = opts || {};
    var rawText = String(opts.text || '');
    var images = Array.isArray(opts.images) ? opts.images : [];
    var includeEnter = !!opts.includeEnter;
    // The path acceptance and
    // quoting below follow the SESSION's machine flavor, never the browser's. The flavor is an
    // argument; a caller that does not thread one (every caller today) folds to 'posix', so the
    // planned bytes for a POSIX session are identical to before this change.
    var flavor = opts.flavor === 'win32' ? 'win32' : 'posix';

    // Only images with a usable absolute path become plannable image pastes.
    // Images without one leave their label as literal text — same graceful
    // no-op as before. Keep first-seen quoted path per label (current behavior
    // substitutes every occurrence of a label the same way).
    var labelToQuotedPath = {};
    var labelOrder = [];
    for (var idx = 0; idx < images.length; idx++) {
      var img = images[idx] || {};
      var label = String(img.label || ('[Image #' + (idx + 1) + ']'));
      var rawPath = String((img && (img.path || img.file_path)) || '').trim();
      if (!label || !_isAbsoluteForFlavor(rawPath, flavor)) continue;
      if (!Object.prototype.hasOwnProperty.call(labelToQuotedPath, label)) {
        labelToQuotedPath[label] = Transport.quoteProviderPath(rawPath, flavor);
        labelOrder.push(label);
      }
    }

    var steps = [];
    var substituted = false;

    if (labelOrder.length === 0) {
      // No plannable images — single text paste, identical bytes to today's
      // single-write behavior for this item.
      _pushTextStep(steps, rawText);
    } else {
      // Split on every occurrence of every plannable label, longest label first
      // so "[Image #1]" can never clobber a prefix of "[Image #11]".
      var labels = labelOrder.slice().sort(function (a, b) { return b.length - a.length; });
      var pattern = new RegExp('(' + labels.map(_escapeRegExp).join('|') + ')', 'g');
      var parts = rawText.split(pattern);
      for (var i = 0; i < parts.length; i++) {
        var part = parts[i];
        if (Object.prototype.hasOwnProperty.call(labelToQuotedPath, part)) {
          steps.push({ type: 'paste', data: Transport.bracketedPastePayload(labelToQuotedPath[part]), holdMs: IMAGE_PASTE_HOLD_MS });
          substituted = true;
        } else {
          _pushTextStep(steps, part);
        }
      }
    }

    if (includeEnter) steps.push({ type: 'enter', data: '\r', holdMs: 0 });

    return { steps: steps, substituted: substituted };
  }

  var api = { buildTerminalQueuePlan: buildTerminalQueuePlan, TEXT_PASTE_HOLD_MS: TEXT_PASTE_HOLD_MS, IMAGE_PASTE_HOLD_MS: IMAGE_PASTE_HOLD_MS };
  if (typeof window !== 'undefined') window.TerminalQueuePlan = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();

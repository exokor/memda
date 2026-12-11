'use strict';
// Memda composer autosize.
//
// The shared conversation (`public/js/memda/chat-conversation.js`) renders the composer textarea
// `.memda-chat-input` with `rows="1"`, and nothing ever set its height — so the box stayed one line
// tall while its content scrolled, and the stylesheet's own `max-height: 120px`
// (`public/css/memda.css`) was dead. This module is the ONE owner of that behaviour:
// `fit(textarea)` sizes the box to its content between one line and the CSS `max-height`, and a
// document-level listener set re-fits it on input, on focus, on Enter-without-Shift (which sends),
// and after a click on the Send button (the send path clears `value` programmatically, which fires
// no `input` event).
//
// WHY THE SEND LISTENERS BUBBLE (and why no deferred frame): `_sendChat` clears the textarea
// synchronously (`input.value = ''`, chat-conversation.js:1852), and the Send button dispatches
// through a BUBBLE-phase delegated listener on the pane (chat-conversation.js:2109-2110), while the
// Enter-to-send handler sits on the textarea itself (chat-conversation.js:1059-1067). A listener on
// `document` in the BUBBLE phase therefore runs strictly AFTER the send has emptied the box, so a
// plain synchronous `fit` measures the emptied textarea and the box collapses in the same task.
// Neither a capture-phase listener nor a microtask works here: capture would run BEFORE the send,
// and the browser drains the microtask queue after EACH listener callback, so a microtask queued
// from a click handler still observes the stale, not-yet-cleared value. No frame scheduling (rAF) is
// needed at all — which also keeps this file off the raf-site lint and off the stabilization lint's
// recovery-timer surface.
//
// It touches nothing but the textarea's own `style`, reaches no network, and carries no
// `surface ===` gate — the view-boundary lint (bin/memda-view-boundary-lint.js) allows all of that.
//
// UMD wrapper mirrors public/js/memda/dictation.js: usable as a browser global
// (`window.MemdaComposerAutosize`) and via Node `require` for the unit tests.
//@provides: MemdaComposerAutosize
(function(root, factory) {
  var api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MemdaComposerAutosize = api;
})(typeof window !== 'undefined' ? window : this, function(root) {

  var INPUT_SELECTOR = '.memda-chat-input';
  var SEND_SELECTOR = '.memda-chat-send';
  var INPUT_ID = 'memda-chat-input';
  // The install guard lives on the window, not in module scope: the page loads this script once,
  // but a re-evaluation (a second <script> tag, a bundler) must never double the listeners.
  var INSTALL_FLAG = '__memdaComposerAutosizeInstalled';
  var DEFAULT_MAX_HEIGHT = 120;

  // `root` is `window` in a browser and `this` under a Node `require` (which is `module.exports`),
  // so read the environment off the global object when `root` carries no document.
  var win = (root && root.document) ? root : (typeof globalThis !== 'undefined' ? globalThis : root);

  function computedStyle(el) {
    var gcs = typeof getComputedStyle === 'function' ? getComputedStyle : (win && win.getComputedStyle);
    return gcs ? gcs(el) : null;
  }

  // Clamp the textarea between one line and the stylesheet's `max-height` (120px fallback).
  // `height:'auto'` first so `scrollHeight` measures the CONTENT, not the current box.
  function fit(textarea) {
    if (!textarea || !textarea.style) return;
    textarea.style.height = 'auto';
    var style = computedStyle(textarea);
    var max = parseFloat(style && style.maxHeight) || DEFAULT_MAX_HEIGHT;
    textarea.style.height = Math.min(textarea.scrollHeight, max) + 'px';
    textarea.style.overflowY = textarea.scrollHeight > max ? 'auto' : 'hidden';
  }

  function matches(el, selector) {
    return !!(el && typeof el.matches === 'function' && el.matches(selector));
  }

  // `input` / `focusin`: a refit of whatever composer the event came from.
  function refit(event) {
    var target = event && event.target;
    if (matches(target, INPUT_SELECTOR)) fit(target);
  }

  // Mirrors the conversation's own "send" predicate (chat-conversation.js:1058-1067): it bails on an
  // IME composition and otherwise sends on Enter without Shift. This listener is on `document` in the
  // BUBBLE phase, so it runs after that handler has already called `_sendChat()` and cleared `value`,
  // and a synchronous `fit` therefore sees the emptied box.
  function onKeydown(event) {
    var target = event && event.target;
    if (!matches(target, INPUT_SELECTOR)) return;
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    fit(target);
  }

  // A click on the Send button (bubble phase on `document`, so after the pane's delegated handler has
  // run `_sendChat`). Re-query the composer: the send path may have re-rendered it (renderChatUI).
  function onClick(event) {
    var target = event && event.target;
    var send = target && typeof target.closest === 'function'
      ? target.closest(SEND_SELECTOR)
      : (matches(target, SEND_SELECTOR) ? target : null);
    if (!send) return;
    var doc = win && win.document;
    var input = doc && typeof doc.getElementById === 'function' ? doc.getElementById(INPUT_ID) : null;
    if (input) fit(input);
  }

  function install() {
    var doc = win && win.document;
    if (!win || win[INSTALL_FLAG] || !doc || typeof doc.addEventListener !== 'function') return false;
    // Capture: these must run even if something inside the pane stops propagation.
    doc.addEventListener('input', refit, true);
    doc.addEventListener('focusin', refit, true);
    // BUBBLE (no capture flag): the conversation's own send handlers are on the textarea (keydown)
    // and on the pane (click), both descendants of `document`, so bubbling is what puts this refit
    // AFTER `_sendChat` has cleared `value`. Capture here would measure the stale, pre-send text.
    doc.addEventListener('keydown', onKeydown);
    doc.addEventListener('click', onClick);
    win[INSTALL_FLAG] = true;
    return true;
  }

  install();

  return { fit: fit, install: install };
});

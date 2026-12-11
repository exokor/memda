'use strict';
// Memda composer dictation.
//
// This is ALL that survives of the Listening product: browser Web Speech
// recognition typed into a target input, with one optional server pass
// (`POST /api/memda/dictation/refine`) that adds punctuation and fixes
// capitalization. No recording, no upload, no speakers, no notes, no calendar —
// those routes and their server modules are deleted.
//
// One module, three call sites, zero duplicated logic:
//   1. the Memda chat composer  (public/js/memda.js → MD.renderChat)
//   2. the terminal path         (public/index.html, target = terminalTarget())
//   3. the phone composer        (public/m/app.js)
//
// UMD wrapper mirrors public/js/memda/transport.js: usable as a browser global
// (`window.MemdaDictation`) and via Node `require` for unit tests.
//
// The `api` option is the shell transport (`MemdaTransport.desktop({base})`) or
// any object exposing `post(path, body)`; the view-boundary lint forbids
// `fetch(`/`XMLHttpRequest`/`window.api` under public/js/memda/**, so the
// network seam is always injected, never reached for.
(function(root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MemdaDictation = api;
})(typeof window !== 'undefined' ? window : globalThis, function() {
  'use strict';

  // Static, non-interpolated markup — never built from user or server strings.
  var MIC_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"'
    + ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    + '<path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/>'
    + '<path d="M19 10v2a7 7 0 0 1-14 0v-2"/>'
    + '<line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/></svg>';

  var REFINE_PATH = '/dictation/refine';
  var MIC_CLASS = 'memda-dictation-mic';
  var MIC_ACTIVE_CLASS = 'memda-dictation-mic-active';
  // Chrome's SpeechRecognition ends itself after a pause. Restart it — but give
  // up after this many consecutive no-result end events instead of spinning.
  var MAX_NO_RESULT_RESTARTS = 4;

  // Exactly one dictation may run at a time (one microphone, one caret).
  var active = null;
  // The api/lang of the most recent attach(), so the keyboard shortcut
  // (`toggleFocused`) can start dictation without a button of its own.
  var lastApi = null;
  var lastLang = null;

  function defaultLang() {
    if (typeof navigator !== 'undefined' && navigator && navigator.language) return navigator.language;
    return 'en-US';
  }

  function speechRecognitionCtor() {
    if (typeof window === 'undefined' || !window) return null;
    return window.SpeechRecognition || window.webkitSpeechRecognition || null;
  }

  function isSupported() {
    return typeof speechRecognitionCtor() === 'function';
  }

  function isTerminalProxy(target) {
    return !!(target && target.isTerminalProxy === true);
  }

  function isContentEditable(el) {
    if (!el) return false;
    if (el.isContentEditable === true) return true;
    return typeof el.getAttribute === 'function' && el.getAttribute('contenteditable') === 'true';
  }

  function hasClass(el, cls) {
    return !!(el && el.classList && typeof el.classList.contains === 'function' && el.classList.contains(cls));
  }

  // xterm keeps a hidden textarea for keyboard input; it is never a dictation
  // target (writing .value does nothing — xterm reads key events).
  function isXtermHelper(el) {
    return hasClass(el, 'xterm-helper-textarea');
  }

  function isTextTarget(el) {
    if (!el || isXtermHelper(el) || el.readOnly === true) return false;
    if (el.tagName === 'TEXTAREA') return true;
    if (el.tagName === 'INPUT' && (!el.type || el.type === 'text' || el.type === 'search')) return true;
    return isContentEditable(el);
  }

  function getText(target) {
    if (!target) return '';
    if (isTerminalProxy(target)) return typeof target.getText === 'function' ? String(target.getText() || '') : '';
    // Plain text, not markup: contentEditable targets here are single-text-node
    // editors (the phone composer normalises to one), so textContent and innerText
    // agree — and textContent has no layout dependency.
    if (isContentEditable(target)) return target.textContent == null ? '' : String(target.textContent);
    return target.value == null ? '' : String(target.value);
  }

  function setText(target, text) {
    if (!target || isTerminalProxy(target)) return; // terminal text leaves through target.send()
    if (isContentEditable(target)) target.textContent = text;
    else target.value = text;
    if (typeof target.dispatchEvent === 'function' && typeof Event === 'function') {
      target.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  function scrollToEnd(target) {
    if (!target || isTerminalProxy(target)) return;
    try {
      var end = getText(target).length;
      target.scrollTop = target.scrollHeight;
      if (typeof target.setSelectionRange === 'function') target.setSelectionRange(end, end);
    } catch (error) { /* expected: detached or hidden input has no selection API */ }
  }

  function needsLeadingSpace(base, addition) {
    if (!base) return false;
    if (/\s$/.test(base)) return false;
    return !/^\s/.test(addition);
  }

  // ── Refinement (one request per recognised span) ──
  //
  // Every final span is written into the target verbatim first — the raw words
  // are never withheld — and then replaced in place when the server answers.
  // Only the dictated span is ever rewritten; text the user already had, and any
  // later span, is left exactly where it was.
  function refineSpan(session, span) {
    if (isTerminalProxy(session.target)) return; // terminal output is never refined
    var api = session.api;
    if (!api || typeof api.post !== 'function') return;
    var text = String(span.raw || '').trim();
    if (!text) return;
    api.post(REFINE_PATH, { text: text, lang: session.lang }).then(function(result) {
      var refined = result && typeof result.text === 'string' ? result.text : '';
      if (!refined || refined === text) return;
      applyRefined(session, span, refined);
    }).catch(function(error) {
      // Silent: the raw transcript is already in the composer, which is the
      // correct degraded experience. Refinement is a nicety, not a guarantee.
      void error;
    });
  }

  function applyRefined(session, span, refined) {
    if (isTerminalProxy(session.target)) return;
    if (!session.spans || session.spans.indexOf(span) === -1) return;
    var current = getText(session.target);
    var raw = span.prefix + span.raw;
    if (current.substring(span.start, span.end) !== raw) {
      // The user edited (or deleted) the span while the model was thinking.
      // Their edit wins — drop the span and leave the text alone.
      session.spans.splice(session.spans.indexOf(span), 1);
      return;
    }
    var replacement = span.prefix + refined;
    var delta = replacement.length - raw.length;
    setText(session.target, current.substring(0, span.start) + replacement + current.substring(span.end));
    span.raw = refined;
    span.end = span.start + replacement.length;
    for (var i = 0; i < session.spans.length; i++) {
      var other = session.spans[i];
      if (other !== span && other.start > span.start) { other.start += delta; other.end += delta; }
    }
    session.committed = getText(session.target).length;
    scrollToEnd(session.target);
  }

  // ── Transcript application ──

  function appendFinal(session, final) {
    var target = session.target;
    if (isTerminalProxy(target)) {
      // TUI programs echo their own input, so the proxy takes the raw words
      // through the PTY bridge and nothing is refined or previewed. `send` — not
      // `write` — because this never touches xterm's buffer: it is the same
      // window._ctmSendToTerminal path the composer's send button uses.
      if (typeof target.send === 'function') target.send(final);
      return;
    }
    var current = getText(target);
    var base = current.substring(0, session.committed);
    var prefix = needsLeadingSpace(base, final) ? ' ' : '';
    var start = base.length;
    setText(target, base + prefix + final);
    session.committed = getText(target).length;
    scrollToEnd(target);
    var span = { start: start, end: session.committed, prefix: prefix, raw: final };
    session.spans.push(span);
    refineSpan(session, span);
  }

  function showInterim(session, interim) {
    var target = session.target;
    if (isTerminalProxy(target)) return; // never type half-recognised words into a PTY
    var current = getText(target);
    var base = current.substring(0, session.committed);
    setText(target, base + (needsLeadingSpace(base, interim) ? ' ' : '') + interim);
    scrollToEnd(target);
  }

  function commitInterim(session) {
    var interim = session.interim;
    session.interim = '';
    if (!interim || isTerminalProxy(session.target)) return;
    var current = getText(session.target);
    var base = current.substring(0, session.committed);
    setText(session.target, base + (needsLeadingSpace(base, interim) ? ' ' : '') + interim);
    session.committed = getText(session.target).length;
    scrollToEnd(session.target);
  }

  function onResult(session, event) {
    if (!session || session.stopped) return;
    session.gotResult = true;
    session.restartCount = 0;
    var results = (event && event.results) || [];
    var final = '';
    var interim = '';
    for (var i = (event && event.resultIndex) || 0; i < results.length; i++) {
      var result = results[i];
      var transcript = result && result[0] ? String(result[0].transcript || '') : '';
      if (result && result.isFinal) final += transcript;
      else interim = transcript;
    }
    if (final) {
      session.interim = '';
      appendFinal(session, final);
    } else if (interim) {
      session.interim = interim;
      showInterim(session, interim);
    }
  }

  // A FRESH SpeechRecognition instance per launch: Chrome's SR locks up after a
  // "network" error, and reusing the instance does not recover it.
  function launch(session) {
    if (session.stopped) return;
    var Ctor = speechRecognitionCtor();
    if (!Ctor) return;
    var recognition = new Ctor();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = session.lang;
    session.recognition = recognition;

    recognition.onresult = function(event) { onResult(session, event); };
    recognition.onerror = function(event) {
      var code = event && event.error;
      if (code === 'no-speech' || code === 'aborted') return;
      if (code === 'not-allowed' || code === 'service-not-allowed') {
        // Permission refused — stop rather than restart into the same refusal.
        stop();
      }
    };
    recognition.onend = function() {
      // Detach before any restart so a stale listener can never fire twice.
      recognition.onresult = null;
      recognition.onerror = null;
      recognition.onend = null;
      if (session.stopped) return;
      session.recognition = null;
      if (!session.gotResult) session.restartCount += 1;
      if (session.restartCount > MAX_NO_RESULT_RESTARTS) { stop(); return; }
      session.gotResult = false;
      setTimeout(function() { launch(session); }, session.restartCount < 2 ? 250 : 1000);
    };

    try {
      recognition.start();
    } catch (error) {
      // "already started" — the previous instance had not released the mic yet.
      void error;
    }
  }

  function start(target, api, lang, button) {
    if (!target) return false;
    if (!isSupported()) return false;
    if (active) stop();
    var session = {
      target: target,
      api: api || null,
      lang: lang || defaultLang(),
      committed: getText(target).length,
      spans: [],
      interim: '',
      recognition: null,
      button: button || null,
      stopped: false,
      restartCount: 0,
      gotResult: false,
    };
    active = session;
    launch(session);
    if (session.button) session.button.classList.add(MIC_ACTIVE_CLASS);
    return true;
  }

  // Idempotent: safe to call from a tab switch even when nothing is running.
  function stop() {
    var session = active;
    if (!session) return false;
    active = null;
    session.stopped = true;
    commitInterim(session);
    var recognition = session.recognition;
    if (recognition) {
      recognition.onresult = null;
      recognition.onerror = null;
      recognition.onend = null;
      try { recognition.stop(); } catch (error) { /* expected: already ended */ }
    }
    session.recognition = null;
    session.spans = [];
    if (session.button && session.button.classList) session.button.classList.remove(MIC_ACTIVE_CLASS);
    return true;
  }

  function terminalTarget() {
    // The terminal has no readable "value" — xterm owns the buffer — and its
    // output must never be rewritten, so `isTerminalProxy` both skips
    // refinement and routes the words through the PTY bridge. The delivery
    // method is `send`, mirroring window._ctmSendToTerminal: dictation never
    // writes to the xterm buffer directly.
    return {
      isTerminalProxy: true,
      getText: function() { return ''; },
      send: function(text) {
        if (typeof window === 'undefined' || !window) return false;
        if (typeof window._ctmSendToTerminal !== 'function') return false;
        return window._ctmSendToTerminal(text);
      },
    };
  }

  function hasActiveTerminal() {
    if (typeof window === 'undefined' || !window) return false;
    if (typeof window._ctmGetActiveTerminal !== 'function') return false;
    try { return !!window._ctmGetActiveTerminal(); } catch (error) { return false; }
  }

  // The composer row owns exactly one input; a caller may always name the target
  // explicitly instead (which every shipped call site does).
  function firstInput(el) {
    if (!el) return null;
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') return el;
    var kids = el.children || el.childNodes || [];
    for (var i = 0; i < kids.length; i++) {
      var found = firstInput(kids[i]);
      if (found) return found;
    }
    return null;
  }

  // `target` may be a function, resolved at press time: the topbar mic passes
  // `focusedTarget` so it dictates into whatever has focus (an input, or the
  // active terminal) — the one entry point the terminal has, since a TUI owns
  // its screen and has no composer element to attach to.
  function resolveTarget(composerEl, options) {
    if (options && typeof options.target === 'function') return options.target();
    if (options && options.target) return options.target;
    return firstInput(composerEl);
  }

  /**
   * Add ONE mic button to `composerEl`. Pressing it dictates into `options.target`
   * (or, when omitted, the first input inside `composerEl`) and stops on a second
   * press.
   *
   * options:
   *   api     {post(path, body)} transport — omit to dictate without refinement
   *   lang    BCP-47 tag for the recogniser; defaults to navigator.language
   *   target  the dictation target: an <input>/<textarea>/contentEditable element,
   *           or a terminal proxy (`MemdaDictation.terminalTarget()`, marked with
   *           `isTerminalProxy: true`), or a function returning one at press time
   */
  function attach(composerEl, options) {
    options = options || {};
    var api = options.api || null;
    var lang = options.lang || defaultLang();
    lastApi = api;
    lastLang = lang;
    var noop = { detach: function() {} };
    if (!composerEl || typeof composerEl.appendChild !== 'function') return noop;

    var button = document.createElement('button');
    button.type = 'button';
    button.className = MIC_CLASS;
    button.title = 'Dictate (Ctrl+Shift+R)';
    button.setAttribute('aria-label', 'Dictate');
    button.innerHTML = MIC_SVG;
    // Pressing the mic must not take focus from the composer it dictates into.
    button.addEventListener('pointerdown', function(event) {
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
    });
    button.addEventListener('click', function(event) {
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
      if (active && active.button === button) { stop(); return; }
      var target = resolveTarget(composerEl, options);
      if (!target) return;
      start(target, api, lang, button);
    });
    composerEl.appendChild(button);

    return {
      button: button,
      detach: function() {
        if (active && active.button === button) stop();
        if (typeof button.remove === 'function') button.remove();
        else if (button.parentNode && typeof button.parentNode.removeChild === 'function') button.parentNode.removeChild(button);
      },
    };
  }

  // Where the keyboard shortcut dictates: the focused composer input if there is
  // one, else the active terminal through the PTY bridge (that is the "terminal
  // composer" case — a TUI owns the screen, so there is no <input> to write to).
  function focusedTarget() {
    if (typeof document === 'undefined' || !document) return null;
    var el = document.activeElement || null;
    if (isTextTarget(el)) return el;
    if (isXtermHelper(el) || hasActiveTerminal()) return terminalTarget();
    return null;
  }

  /**
   * Ctrl+Shift+R: start dictation into whatever has focus (composer input, or the
   * active terminal), or stop the one that is running. Returns true when a
   * dictation is running afterwards, false when nothing could be started/stopped.
   */
  function toggleFocused(options) {
    options = options || {};
    if (active) { stop(); return false; }
    return start(focusedTarget(), options.api || lastApi, options.lang || lastLang || defaultLang(), null);
  }

  function isActive() {
    return !!active;
  }

  return {
    attach: attach,
    terminalTarget: terminalTarget,
    focusedTarget: focusedTarget,
    toggleFocused: toggleFocused,
    stop: stop,
    isActive: isActive,
    isSupported: isSupported,
    _test: {
      REFINE_PATH: REFINE_PATH,
      MIC_CLASS: MIC_CLASS,
      MIC_ACTIVE_CLASS: MIC_ACTIVE_CLASS,
      focusedTarget: focusedTarget,
      firstInput: firstInput,
    },
  };
});

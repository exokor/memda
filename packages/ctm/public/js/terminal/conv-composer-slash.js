'use strict';

// The Conv
// composer's "/" skill picker.
//
// This is an ATTACH layer, not a second picker. Every behaviour — the list, the fuzzy filter, the
// Arrow/Enter/Tab/Escape contract and the insert — already lives in the desktop prompt editor's picker
// (`window.PE`, public/js/prompts.js:4486-4990), which drives the prompt editor, the queue panel and
// the Memda composer. The composer here is the one `agent-ui-primitives.createComposer` builds and
// public/js/terminal/conv-composer.js mounts, so this module only:
//
//   1. stamps the textarea with the `data-skill-*` context the picker reads (agent, cwd, session id,
//      open-on-empty, picker owner) — the same contract the phone composer and the Term view use;
//   2. runs `PE.checkSlashTriggerAtCursor` on `input` (typing) and `click`;
//   3. gives `PE.onSlashPickerKeydown` FIRST REFUSAL on keys while the picker owns this textarea: a
//      CAPTURE-phase keydown on the composer root runs before the primitive's own Enter-submit /
//      Escape-stop handlers on the textarea (agent-ui-primitives.js createComposer), and
//      stopPropagation() + preventDefault() keep those from firing — so Enter/Tab inserts the skill and
//      Escape only closes the list;
//   4. hides the picker on blur, after the delay every existing caller uses
//      (public/js/memda-session.js:9002-9006) so a mousedown on a result still lands.
//
// prompts.js loads LATER than this file (public/index.html: the composer scripts at ~2596/2783, PE at
// ~39381), so `window.PE` is resolved at EVENT time, never at load — a page that somehow never loads
// prompts.js simply has no picker and no crash.

(function attachConvComposerSlash(root) {
  'use strict';

  // The picker-owner tag (PE writes it to `#slash-picker[data-owner]`) and the blur delay matching the
  // Memda composer's own hide-on-blur.
  const SLASH_PICKER_OWNER = 'conv';
  const BLUR_HIDE_DELAY_MS = 200;

  // Phone parity (public/m/app.js normalizeSkillAgent, m/app.js:12017-12026): collapse whatever the
  // session calls its agent into the small set the autocomplete route knows, and pass anything else
  // through trimmed. Kept as an exact copy of that ladder so the two cannot drift.
  function normalizeSkillAgent(value) {
    const text = String(value || '').toLowerCase();
    if (/claude/.test(text)) return 'claude';
    if (/codex/.test(text)) return 'codex';
    if (/gemini/.test(text)) return 'gemini';
    if (/opencode|open-code/.test(text)) return 'opencode';
    // The command word (never a substring such as `/x/dshell`).
    if (/^(?:\S*\/)?dsh(?:\s|$)/.test(text) || /deepseek/.test(text)) return 'dsh';
    if (/(?:memda)/.test(text)) return 'memda';
    return text.trim();
  }

  function sessionFor(sessionId) {
    if (!sessionId) return null;
    if (typeof state === 'undefined' || !state || !state.sessions
        || typeof state.sessions.get !== 'function') return null;
    return state.sessions.get(sessionId) || null;
  }

  // The agent for a session: the page's own classifier first (index.html `_clientAgentTypeForSession`,
  // the single source of truth the Term view's picker reads), then the raw session meta. A plain shell
  // has no skill list, so it is reported as empty (runtime-09.js:306-318 does the same).
  function agentTypeForSession(session) {
    if (typeof _clientAgentTypeForSession === 'function') {
      // expected: the classifier is a render-side signal; a session it cannot classify falls through
      // to the raw meta below.
      try {
        const classified = _clientAgentTypeForSession(session);
        if (classified) return classified;
      } catch (error) { /* expected: fall through to the session meta */ }
    }
    const meta = (session && session.meta) || {};
    return meta.agentType || meta.agent_type || (session && session.agentType)
      || meta.cmd || (session && session.cmd) || '';
  }

  // The context the lead attaches with, derived from the live session map. Guards everywhere: a
  // session that is not registered yet yields an empty context rather than throwing, and the composer
  // then simply requests the default skill list.
  function ctxForSession(sessionId) {
    const session = sessionFor(sessionId);
    const agent = normalizeSkillAgent(agentTypeForSession(session));
    // runtime-09.js `_terminalSkillAutocompletePath`: cwd first, then the project fields the session
    // payload may carry instead.
    const cwd = (session && (session.meta?.cwd || session.cwd
      || session.meta?.project || session.project)) || '';
    return {
      sessionId: sessionId ? String(sessionId) : '',
      agent: agent === 'shell' ? '' : agent,
      cwd: String(cwd || ''),
    };
  }

  function resolvePromptEditor() {
    const pe = root.PE;
    return (pe && typeof pe === 'object') ? pe : null;
  }

  function attach(composer, ctx) {
    if (!composer || !composer.input) return function detach() {};
    const input = composer.input;
    const context = ctx || {};

    if (context.agent) input.dataset.skillAgent = String(context.agent);
    if (context.cwd) input.dataset.skillCwd = String(context.cwd);
    if (context.sessionId) input.dataset.skillSessionId = String(context.sessionId);
    // A bare `/` opens the list (phone parity). Opt-in per input so the prompt editor and the
    // queue panel keep their "needs one letter" behaviour (prompts.js checkSlashTriggerAtCursor).
    input.dataset.skillOpenOnEmpty = '1';
    input.dataset.skillPickerOwner = SLASH_PICKER_OWNER;

    function runTrigger() {
      const pe = resolvePromptEditor();
      if (!pe || typeof pe.checkSlashTriggerAtCursor !== 'function') return;
      // expected: the picker is a convenience over the composer; a failure in it must never break
      // typing, so it is reported and swallowed.
      try { pe.checkSlashTriggerAtCursor(input); }
      catch (error) {
        console.warn('[conv-composer-slash] slash trigger failed:', error && error.message ? error.message : error);
      }
    }

    function onKeydown(event) {
      // Only keys on this composer's own textarea are the picker's business.
      if (event && event.target && event.target !== input) return;
      const pe = resolvePromptEditor();
      if (!pe || typeof pe.onSlashPickerKeydown !== 'function') return;
      // The picker must own the keyboard for THIS input before we take the key: a visible picker for
      // another owner (or a pending lookup for one) is left alone (one visible owner).
      if (typeof pe.isSlashPickerOpenFor === 'function' && !pe.isSlashPickerOpenFor(input)) return;
      let handled = false;
      // expected: a picker failure must not swallow the keystroke silently — report it and let the
      // composer handle the key normally.
      try { handled = pe.onSlashPickerKeydown(event) === true; }
      catch (error) {
        console.warn('[conv-composer-slash] picker keydown failed:', error && error.message ? error.message : error);
        return;
      }
      // The capture listener runs BEFORE the primitive's target-phase handlers, so stopping the event
      // here is what keeps a picker Enter from also submitting the prompt and a picker Escape
      // from also stopping the run.
      if (handled) {
        if (typeof event.stopPropagation === 'function') event.stopPropagation();
        if (typeof event.preventDefault === 'function') event.preventDefault();
      }
    }

    function onBlur() {
      setTimeout(() => {
        // A click on a result moves focus away only long enough for it to land; only hide when focus
        // has really left this textarea (public/js/memda-session.js:9002-9006).
        if (root.document && root.document.activeElement === input) return;
        const pe = resolvePromptEditor();
        if (pe && typeof pe.hideSlashPicker === 'function') pe.hideSlashPicker();
      }, BLUR_HIDE_DELAY_MS);
    }

    input.addEventListener('input', runTrigger);
    input.addEventListener('click', runTrigger);
    input.addEventListener('blur', onBlur);
    // CAPTURE phase on the composer root (the footer createComposer built), so this outranks the
    // textarea's own keydown handler.
    composer.addEventListener('keydown', onKeydown, true);

    return function detach() {
      input.removeEventListener('input', runTrigger);
      input.removeEventListener('click', runTrigger);
      input.removeEventListener('blur', onBlur);
      composer.removeEventListener('keydown', onKeydown, true);
    };
  }

  const api = Object.freeze({ attach, ctxForSession, normalizeSkillAgent });
  root.CTMConvComposerSlash = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);

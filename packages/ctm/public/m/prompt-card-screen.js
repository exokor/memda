'use strict';

// The phone's ONE inline
// prompt view — the decision rows drawn INSIDE the session detail view — and the
// timeline mount pass that builds them. Split out of public/m/prompt-card.js because
// that file is at its 1500-line cap and the card needed room for its own `‹ Back` hide control.
//
// The same rules as the card itself: every character drawn comes from `textContent`, there is
// exactly ONE renderer for every surface, and nothing here matches a command, provider or
// screen phrase. It holds no state of its own — the card passes its live `state` object and the
// primitives it already builds — so both files read one model and one card state.
//
// Dual-mode like its siblings: a browser global for the phone shell (loaded BEFORE prompt-card.js in
// public/m/index.html), module.exports for Node and the unit tests.

(function exposePromptCardScreen(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMPromptCardScreen = api;
})(typeof globalThis === 'object' ? globalThis : this, function createModule() {
  // ── the ONE inline prompt view ─────────────────────────────────────────────────────────────────
  // This is the phone's decision row drawn INSIDE the session detail view (it is NOT the #prompt-card
  // sheet). It draws a `PhonePrompt`'s header, options, question form, nav/submit rows and refuse row
  // with `textContent` only, and shares `optionRowNode` / `refuseCopy` with the sheet, so there is
  // exactly one implementation. Every button label here is either the server payload's own
  // string or a phone UI constant below; nothing is matched against provider text.
  function createInlineRenderer(deps) {
    const { state, el, button, setAttribute, setHidden, drawOptions, refuseCopy, Model } = deps;
    // Phone UI constants. None of these is ever matched against provider text: the two words
    // the server sends (a control row's own label, a question's own text) are drawn as data.
    const NAV_BACK = '‹ Back';
    const NAV_NEXT = 'Next ›';
    // The advance label on the last question tab. The model's structural `flow.nextIsReview`
    // chooses between this and NAV_NEXT; the server's control-row string is never drawn or compared.
    const NAV_REVIEW = 'Review answers ›';
    const MENU_SUBMIT = 'Submit selection';
    const FORM_SUBMIT = 'Submit answers';
    const OTHER_LABEL = 'Other';
    const OTHER_PLACEHOLDER = 'Type something';
    const STEPS_LABEL = 'Questions';
    const REVIEW_STEP = 'Review';
    const CAPTION_MULTI = 'Pick any that apply';
    const WARNING_UNANSWERED = '⚠ Some questions are unanswered';
    const RECAP_LABEL = 'Your answers';
    const OUTCOME_SENT = 'Answers sent.';
    const OUTCOME_NOT_PENDING = 'This question was already answered or timed out.';
    const OUTCOME_ERROR = 'Could not send these answers. Check each question and try again.';
    // The form's in-progress answers, kept by the server's requestId: a re-render with the
    // same requestId keeps them; a new request (or the form disappearing) discards them.
    let form = { requestId: '', entries: [], outcome: '' };
    // A checkbox row tapped on the phone flips right away and stays pending until a tail shows the
    // server state. The marker is keyed by the row's own action key (`<menuKey>:<value>`), survives the
    // outbox round trip, and is cleared by a tail (clearToggleMarkers) or a refused delivery.
    const toggleMarkers = {};

    // The app calls this on every tail so the state tracks the live request.
    function syncInlineForm(questions, requestId) {
      const list = Array.isArray(questions) ? questions : [];
      const id = String(requestId || '');
      if (form.requestId !== id) form = { requestId: id, entries: list.map(() => ({ chosen: [], other: '' })), outcome: '' };
      else if (form.entries.length !== list.length) form.entries = list.map((_, index) => form.entries[index] || { chosen: [], other: '' });
      return form;
    }

    // The app's outbox calls this with the delivery outcome of the form currently on screen.
    function noteFormOutcome(requestId, kind) {
      const id = String(requestId || '');
      if (!id || id !== form.requestId) return false;
      form.outcome = kind === 'sent' || kind === 'not_pending' || kind === 'error' ? kind : '';
      return true;
    }

    function formOutcomeCopy() {
      if (form.outcome === 'sent') return 'Answers sent.';
      if (form.outcome === 'not_pending') return 'This question was already answered or timed out.';
      if (form.outcome === 'error') return 'Could not send these answers. Check each question and try again.';
      return '';
    }

    function entryFor(index) {
      if (!form.entries[index]) form.entries[index] = { chosen: [], other: '' };
      return form.entries[index];
    }

    // ── the flow strip, the multi-select caption and the review recap (all model-derived) ─────────
    // A read-only step strip. The phone never claims which tab is current (plain text carries no
    // inverse-video tab highlight), only which steps the server reported as answered.
    function stepNode(step) {
      const node = el('span', 'terminal-choice-step');
      if (step && step.answered) {
        node.classList.add('done');
        node.appendChild(el('span', 'terminal-choice-step-check', '✓'));
      }
      node.appendChild(el('span', null, (step && step.label) || ''));
      return node;
    }

    function buildFlow(prompt) {
      if (!prompt.flow) return null;
      const wrap = el('div', 'terminal-choice-steps');
      setAttribute(wrap, 'aria-label', STEPS_LABEL);
      for (const step of prompt.flow.steps) wrap.appendChild(stepNode(step));
      wrap.appendChild(el('span', 'terminal-choice-step', REVIEW_STEP));
      return wrap;
    }

    function buildCaption(prompt) {
      return prompt.multiSelect ? el('div', 'terminal-choice-caption', CAPTION_MULTI) : null;
    }

    function buildWarning(prompt) {
      if (!(prompt.flow && prompt.flow.review && prompt.flow.unanswered)) return null;
      const node = el('div', 'terminal-choice-warning', WARNING_UNANSWERED);
      setAttribute(node, 'role', 'status');
      return node;
    }

    function buildRecap(prompt) {
      const recap = prompt.flow && prompt.flow.review ? prompt.flow.recap : null;
      if (!recap || !recap.length) return null;
      const list = el('ul', 'terminal-choice-recap');
      setAttribute(list, 'aria-label', RECAP_LABEL);
      for (const entry of recap) {
        const item = el('li', null);
        item.appendChild(el('span', 'terminal-choice-recap-question', entry.question));
        item.appendChild(el('span', 'terminal-choice-recap-answer', `→ ${entry.answer}`));
        list.appendChild(item);
      }
      return list;
    }

    // ── the optimistic checkbox markers the app drives from its outbox ─────────────────────────────
    function toggleStates() {
      return toggleMarkers;
    }

    function setToggleMarker(optionKey, checked) {
      const key = String(optionKey || '').trim();
      if (!key) return false;
      toggleMarkers[key] = !!checked;
      repaint();
      return true;
    }

    function clearToggleMarker(optionKey) {
      const key = String(optionKey || '').trim();
      if (!key || !Object.hasOwn(toggleMarkers, key)) return false;
      delete toggleMarkers[key];
      return true;
    }

    function clearToggleMarkers() {
      const keys = Object.keys(toggleMarkers);
      if (!keys.length) return false;
      for (const key of keys) delete toggleMarkers[key];
      return true;
    }

    // The one repaint seam the app installs (app.js configure({deps:{repaint}})): an optimistic flip
    // must be visible in the same frame it was tapped, exactly as the deleted card did.
    function repaint() {
      if (typeof state.deps.repaint === 'function') state.deps.repaint();
    }

    // One radio/checkbox input per option row, resolved from the live DOM by the group it is drawn in.
    function formOptionInput(index, option, type) {
      const input = state.doc.createElement('input');
      setAttribute(input, 'type', type);
      if (type === 'radio') setAttribute(input, 'name', `terminal-form-group-${index}`);
      setAttribute(input, 'value', option.label);
      input.dataset.terminalFormOption = String(index);
      input.dataset.terminalFormLabel = option.label;
      const entry = form.entries[index] || { chosen: [], other: '' };
      input.checked = Array.isArray(entry.chosen) && entry.chosen.includes(option.label);
      return input;
    }

    function buildForm(prompt, opts) {
      const wrap = el('div', 'terminal-choice-form');
      setAttribute(wrap, 'role', 'group');
      setAttribute(wrap, 'aria-label', 'Questions');
      const questions = Array.isArray(prompt.questions) ? prompt.questions : [];
      const submit = button('terminal-choice-submit terminal-choice-form-submit', FORM_SUBMIT, { terminalFormSubmit: 'true' });
      const refreshSubmit = () => {
        submit.disabled = !Model.answersComplete(questions, form.entries) || form.outcome === 'sent';
      };
      questions.forEach((question, index) => {
        const group = el('div', 'terminal-choice-question');
        setAttribute(group, 'role', 'group');
        group.dataset.terminalFormQuestion = String(index);
        // The question is a labelled group: each part it actually carries gets the id the group names
        // (the deleted form renderer's own rule, kept so a screen reader — and the rehomed spec — still
        // reads the question's header and text together).
        const labelled = [];
        const head = el('div', 'terminal-choice-question-head');
        if (question.header) {
          const header = el('span', 'terminal-choice-question-header', question.header);
          setAttribute(header, 'id', `terminal-form-${index}-header`);
          labelled.push(header.id);
          head.appendChild(header);
        }
        if (question.question) {
          const questionText = el('span', 'terminal-choice-question-text', question.question);
          setAttribute(questionText, 'id', `terminal-form-${index}-question`);
          labelled.push(questionText.id);
          head.appendChild(questionText);
        }
        if (question.multiSelect) head.appendChild(el('span', 'terminal-choice-caption', 'Pick any that apply'));
        if (labelled.length) setAttribute(group, 'aria-labelledby', labelled.join(' '));
        group.appendChild(head);
        const type = question.multiSelect ? 'checkbox' : 'radio';
        const rows = el('div', 'terminal-choice-form-options');
        for (const option of question.options) {
          const label = el('label', 'terminal-choice-option-row');
          label.dataset.terminalFormRow = 'option';
          const input = formOptionInput(index, option, type);
          input.addEventListener('change', () => { onFormOptionChange(index, question, input, rows); refreshSubmit(); });
          label.appendChild(input);
          const body = el('span', 'terminal-choice-option-body');
          body.appendChild(el('span', 'terminal-choice-label', option.label));
          if (option.description) body.appendChild(el('span', 'terminal-choice-description', option.description));
          label.appendChild(body);
          rows.appendChild(label);
        }
        rows.appendChild(formOtherRow(index, question, type, rows, refreshSubmit));
        group.appendChild(rows);
        wrap.appendChild(group);
      });
      refreshSubmit();
      submit.addEventListener('click', () => {
        if (submit.disabled || typeof opts.onSubmitForm !== 'function') return;
        opts.onSubmitForm({ requestId: form.requestId, answers: Model.buildAnswers(questions, form.entries) });
      });
      wrap.appendChild(submit);
      const notice = formOutcomeCopy();
      if (notice) wrap.appendChild(el('div', 'terminal-choice-form-notice', notice));
      return wrap;
    }

    function formOtherRow(index, question, type, rows, refreshSubmit) {
      const row = el('div', 'terminal-choice-option-row terminal-choice-other-row');
      row.dataset.terminalFormRow = 'other';
      const check = state.doc.createElement('input');
      setAttribute(check, 'type', type);
      if (type === 'radio') setAttribute(check, 'name', `terminal-form-group-${index}`);
      setAttribute(check, 'value', '__other__');
      setAttribute(check, 'aria-label', 'Other');
      check.dataset.terminalFormOtherCheck = String(index);
      const text = state.doc.createElement('input');
      setAttribute(text, 'type', 'text');
      setAttribute(text, 'inputmode', 'text');
      setAttribute(text, 'autocomplete', 'off');
      text.className = 'terminal-choice-other-input';
      setAttribute(text, 'placeholder', 'Type something');
      setAttribute(text, 'aria-label', 'Type something');
      text.dataset.terminalFormOther = String(index);
      const entry = entryFor(index);
      text.value = String(entry.other || '');
      check.checked = type === 'radio' ? (!entry.chosen.length && String(entry.other || '') !== '') : String(entry.other || '') !== '';
      text.addEventListener('input', () => {
        entry.other = text.value;
        if (type === 'radio') {
          entry.chosen = [];
          rows.querySelectorAll(`input[data-terminal-form-option="${index}"]`).forEach((radio) => { radio.checked = false; });
          check.checked = true;
        } else {
          check.checked = text.value.trim() !== '';
        }
        refreshSubmit();
      });
      check.addEventListener('change', () => {
        if (type !== 'radio') { if (!check.checked) { entry.other = ''; text.value = ''; } }
        else if (check.checked) { entry.chosen = []; rows.querySelectorAll(`input[data-terminal-form-option="${index}"]`).forEach((radio) => { radio.checked = false; }); }
        refreshSubmit();
      });
      row.appendChild(check);
      const body = el('span', 'terminal-choice-option-body');
      body.appendChild(el('span', 'terminal-choice-label', 'Other'));
      body.appendChild(text);
      row.appendChild(body);
      return row;
    }

    function onFormOptionChange(index, question, input, rows) {
      const entry = entryFor(index);
      const label = String(input.dataset.terminalFormLabel || '');
      // The question's own `multiSelect`, never the DOM node's `type` — the model is the one source of
      // truth for single- vs multi-select, and it is what the server payload said.
      if (question && question.multiSelect) {
        if (input.checked) { if (!entry.chosen.includes(label)) entry.chosen.push(label); }
        else entry.chosen = entry.chosen.filter((item) => item !== label);
      } else {
        entry.chosen = input.checked ? [label] : [];
        entry.other = '';
        const otherInput = rows.querySelector(`input[data-terminal-form-other="${index}"]`);
        if (otherInput) otherInput.value = '';
        const otherCheck = rows.querySelector(`input[data-terminal-form-other-check="${index}"]`);
        if (otherCheck) otherCheck.checked = false;
      }
    }

    // The nav / submit rows the server's `flow` and `control` describe, drawn from the model alone.
    // The footer is `‹ Back` plus the advance. The advance label is a PHONE constant chosen
    // by the model's structural `flow.nextIsReview` (lib/terminal-choice.js sets it from the normalized
    // control row), so the phone never draws — or compares — the terminal's own control-row string.
    // Pressing it is the TUI's Enter on that row; on the review step the footer is `‹ Back` alone and
    // the parsed options stand on their own.
    function buildNav(prompt, opts) {
      const wrap = el('div', 'terminal-choice-footer');
      const back = button('terminal-choice-back', NAV_BACK, { promptNav: 'prev' });
      back.addEventListener('click', () => { if (typeof opts.onNav === 'function') opts.onNav('prev'); });
      wrap.appendChild(back);
      if (!(prompt.flow && prompt.flow.review)) {
        const label = prompt.flow && prompt.flow.nextIsReview ? NAV_REVIEW : NAV_NEXT;
        wrap.appendChild(advanceButton('terminal-choice-advance', label, opts));
      }
      return wrap;
    }

    // One control-row button: its own label, one tap, and the caller's submit action.
    function advanceButton(className, label, opts) {
      const node = button(className, label, { promptSubmit: 'true' });
      node.addEventListener('click', () => { if (typeof opts.onSubmit === 'function') opts.onSubmit(); });
      return node;
    }

    // The unnumbered row of a requires-submit menu: one tap submits the current selection.
    function buildMenuSubmit(opts) {
      return advanceButton('terminal-choice-submit', MENU_SUBMIT, opts);
    }

    // The ONE refuse-row rule: `renderRefuseRow` (the sheet) and `buildRefuseRow` (below, the
    // inline rows) both read the sentence and the Retry decision from here, so the two can never drift.
    // `retryAllowed` is the caller's own rule (the sheet allows Retry only for a prompt-level refusal).
    function refuseRowState(code, retryAllowed = true) {
      const copy = refuseCopy(code);
      return { text: copy.text, showRetry: copy.retry !== false && retryAllowed === true };
    }

    function buildRefuseRow(code, opts) {
      if (!code) return null;
      const view = refuseRowState(code, typeof opts.onRetry === 'function');
      const row = el('div', 'prompt-refuserow');
      row.appendChild(el('span', 'prompt-refuse-text', view.text));
      if (view.showRetry) {
        const retry = button('prompt-retry', 'Retry');
        retry.addEventListener('click', () => { opts.onRetry(); });
        row.appendChild(retry);
      }
      return row;
    }

    // Draw the prompt into `container` (cleared first). Returns the wrapper node. This is the ONE
    // renderer: the sheet's own option list and refuse row call the same `drawOptions` / `refuseCopy`,
    // so a surface can never drift from another.
    function renderPromptInto(container, prompt, opts = {}) {
      if (!container || !state.doc) return null;
      container.textContent = '';
      const current = prompt || null;
      const root = el('div', 'prompt-inline');
      root.dataset.promptSource = current ? current.source : '';
      root.dataset.promptState = current ? current.state : 'idle';
      const head = el('div', 'prompt-inline-header');
      head.appendChild(el('span', 'prompt-title', current ? current.title : ''));
      if (current && current.detail) head.appendChild(el('span', 'prompt-detail', current.detail));
      setHidden(head, !(current && (current.title || current.detail)));
      root.appendChild(head);

      const options = el('ul', 'prompt-options');
      drawOptions(options, current, (optionId) => { if (typeof opts.onAnswer === 'function') opts.onAnswer(optionId); });
      root.appendChild(options);

      const flow = current ? buildFlow(current) : null;
      if (flow) root.appendChild(flow);
      const caption = current ? buildCaption(current) : null;
      if (caption) root.appendChild(caption);
      const warning = current ? buildWarning(current) : null;
      if (warning) root.appendChild(warning);
      const recap = current ? buildRecap(current) : null;
      if (recap) root.appendChild(recap);

      if (current && current.questions.length) root.appendChild(buildForm(current, opts));
      else if (current && current.flow) root.appendChild(buildNav(current, opts));
      else if (current && current.requiresSubmit) root.appendChild(buildMenuSubmit(opts));

      const code = current && current.state === 'refused' && current.outcomeCode ? String(current.outcomeCode) : '';
      const refuse = buildRefuseRow(code, opts);
      if (refuse) root.appendChild(refuse);

      container.appendChild(root);
      return root;
    }

    return { renderPromptInto, syncInlineForm, noteFormOutcome, toggleStates, setToggleMarker,
      clearToggleMarker, clearToggleMarkers, refuseRowState };
  }

  // ── the phone timeline's inline mount pass ──────────────────────────────────────────────────────
  // app.js draws the timeline as an HTML string, so its turn functions emit an EMPTY
  // `.prompt-inline-mount`; once those nodes are in the document this pass builds the ONE PhonePrompt
  // and hands it to the ONE renderer with the SAME action bodies the deleted per-surface renderers used
  // (`private-terminal-choice-actions.js` → the app's persisted outbox, injected through `deps`).
  // Rehomed here from app.js so app.js keeps one thin call and its own-line budget
  // stays spent on the timeline instead of on this plumbing.
  function createMountPass(inlineApi, deps) {
    const { Model } = deps;
    // The live PhonePrompt for the surface on screen, with this phone's own outbox/optimistic display
    // state folded in (pending row, disabled rows, a tapped checkbox). The model stays the one source
    // of shape: every display flag here is written back through the fields `normalizeOptions` owns.
    function promptForChoice(current, deps) {
      const source = current.kind === 'resume'
        ? {
          kind: 'resume', sessionId: current.sessionId,
          title: String(current.choice?.title || 'Choose how to continue'),
          fingerprint: current.fingerprint, generation: current.generation,
          options: (Array.isArray(current.choice?.options) ? current.choice.options : []).map((option) => ({
            value: String(option.value ?? ''),
            label: String(option.label ?? option.value ?? 'Continue'),
            selected: option.selected === true,
          })),
        }
        : current.choice;
      const prompt = Model.fromTerminalChoice({ ...source, sessionId: String(current.sessionId || '') });
      const action = deps.choiceAction || {};
      const actionKey = String(current.actionKey || '');
      const queued = deps.outboxEntry(actionKey);
      const busy = !!queued || action.inFlightKey === actionKey;
      const sent = action.sentKey === actionKey && action.stillWaitingKey !== actionKey;
      const pendingValue = String(queued?.body?.value || '');
      const sentValue = sent || action.stillWaitingKey === actionKey ? String(action.sentValue || '') : '';
      const toggles = deps.toggles() || {};
      prompt.key = actionKey;
      prompt.state = busy ? 'pending' : sent ? 'settled' : 'idle';
      prompt.pendingOptionId = pendingValue;
      for (const option of prompt.options) {
        const optionKey = option.checkbox ? Model.choiceOptionKey(actionKey, option.id) : actionKey;
        const rowQueued = option.checkbox ? deps.outboxEntry(optionKey) : queued;
        const rowInFlight = option.checkbox ? action.inFlightKey === optionKey : busy;
        const hasToggle = option.checkbox && Object.hasOwn(toggles, optionKey);
        if (hasToggle) option.checked = !!toggles[optionKey];
        option.pending = option.checkbox
          ? (hasToggle || !!rowQueued || rowInFlight)
          : (!!pendingValue && pendingValue === option.id) || (!!sentValue && sentValue === option.id);
        option.disabled = option.checkbox ? (!!rowQueued || rowInFlight) : (busy || sent);
      }
      return prompt;
    }

    function mountInlinePrompts(box, deps = {}) {
      const mount = box && typeof box.querySelector === 'function' ? box.querySelector('[data-prompt-mount]') : null;
      if (!mount || typeof deps.current !== 'function') return false;
      const current = deps.current();
      if (!current) return false;
      const prompt = promptForChoice(current, deps);
      const fail = (fallback) => (err) => deps.onError(String((err && err.message) || fallback));
      const fingerprint = String(current.fingerprint || '');
      const generation = Math.max(0, Number(current.generation || 0));
      const actionKey = String(current.actionKey || '');
      const options = Array.from(current.choice?.options || []);
      const onAnswer = (optionId) => {
        const option = options.find((item) => String(item.value) === String(optionId));
        if (!option) return;
        if (option.freeText) {
          deps.onFreeText(String(option.value), String(option.label || ''), fingerprint, actionKey, generation);
          return;
        }
        const optionKey = option.checkbox ? Model.choiceOptionKey(actionKey, optionId) : actionKey;
        if (option.checkbox) inlineApi.setToggleMarker(optionKey, !option.checked);
        deps.submitChoice(String(option.value), String(option.label || ''), fingerprint, optionKey, generation)
          .catch(fail('Could not send that choice.'));
      };
      inlineApi.renderPromptInto(mount, prompt, {
        onAnswer,
        onNav: (direction) => {
          // The parent's nav handler hid the skill picker and send menu before
          // moving; the mounted card must too, through the deps it already takes.
          if (typeof deps.beforeNav === 'function') deps.beforeNav();
          deps.actions.submitNav({ direction, fingerprint, actionKey, generation })
            .catch(fail('Could not move to that question.'));
        },
        onSubmit: () => {
          deps.submitForm(fingerprint, actionKey, generation)
            .catch(fail('Could not submit that choice.'));
        },
        onSubmitForm: (payload) => {
          deps.actions.submitAnswers({
            requestId: String(payload?.requestId || ''),
            answers: payload?.answers,
            sessionId: String(current.sessionId || ''),
            fingerprint,
            generation,
          }).catch(fail('Could not send these answers. Check each question and try again.'));
        },
      });
      return true;
    }

    return { mountInlinePrompts };
  }
  return { createInlineRenderer, createMountPass };
});

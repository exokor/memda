'use strict';

// The ONE phone
// decision model. Pure, DOM-free and dual-mode (a browser global for the phone shell, module.exports
// for Node and the unit tests), exactly like its siblings public/js/core/remote-outcome-codes.js and
// public/js/core/provider-user-context-patterns.js.
//
// Every phone decision — an approval, a terminal menu, a question form, a resume prompt, a raw
// screen read — is one `PhonePrompt`. The card (public/m/prompt-card.js) is the ONE renderer; this
// module is the ONE shape. Three adapters build it from today's objects:
//   * fromApprovalWait(cardWait)          → source 'approval',        envelope 'approval.respond'
//   * fromTerminalChoice(tailChoice)      → source 'terminal-choice' | 'question-form' | 'resume',
//                                           envelope 'session.select_choice'
//   * fromScreenPrompt(screenPrompt, sc)  → source 'screen',          envelope 'session.screen_keys'
// or 'session.screen_click'
//
// It contains NO command name, provider name or screen phrase: the no-literal scan covers this
// file, and the only decisions taken are structural (which option answered what, what a Close tap
// sends, when Interrupt is offered). Nothing here touches the DOM — every node the card draws is
// built by prompt-card.js from `textContent` only.
//
// It also owns the two phone-side rules the card cannot get from a single frame:
// * Close's settle outcomes (closed / stepped back / still open), computed from an INJECTED clock and
//     synthetic frames — pure, so the unit test drives them without a timer. Close itself is decided by
//     the server (`intent:'close'`), and every guarded envelope carries the frame's own weak
// `seen_validator`, never a whole-viewport fingerprint;
// * Interrupt's gate (only after a Close that read "still open") and its "never two in a row"
// window, and one-input-in-flight queue with `after_input_seq` propagation.

// The phone card's OWN tables — the key bar, the digit row, the SGR class map and every
// sentence the card owns in one place. Moved here out of public/m/prompt-card.js (size
// discipline): that file sits at its 1500-line cap and this is pure frozen DATA with no DOM, so the
// model holds it and the card reads it back as `Model.CARD_TABLES`. Defined at module scope (not inside
// createModule), so it costs the factory no own-lines (tools/function-size-lint.js).
function buildTables() {
  // The key bar: named keys only, and deliberately no Ctrl-C — Interrupt lives in the "More"
  // overflow behind its own confirm.
  const keys = Object.freeze([
    Object.freeze({ name: 'esc', label: 'Esc' }),
    Object.freeze({ name: 'tab', label: 'Tab' }),
    Object.freeze({ name: 'shift_tab', label: '⇧Tab' }),
    Object.freeze({ name: 'left', label: '←' }),
    Object.freeze({ name: 'up', label: '↑' }),
    Object.freeze({ name: 'down', label: '↓' }),
    Object.freeze({ name: 'right', label: '→' }),
    Object.freeze({ name: 'enter', label: '⏎' }),
  ]);
  const digits = Object.freeze(['1', '2', '3', '4', '5', '6', '7', '8', '9', '0']);
  // ONE place for every sentence
  // the card owns. These are PHONE copy, never screen text and never a provider word.
  const copy = Object.freeze({
    // Row 1: opened before any screen frame has arrived for this session.
    reading: 'Reading the terminal…',
    // Row 2: the provider's ready composer is drawn — there is nothing to answer.
    ready: 'Back at the prompt. Nothing to answer.',
    // Row 3: a turn is running. Nothing to answer, and no guarded key may reach it.
    working: 'The agent is working. Nothing to answer.',
    // Row 14: the relay dropped while the card was open; the last body stays and guarded keys wait
    // for a fresh frame.
    reconnecting: 'Reconnecting…',
    // The two Close outcomes the server settles itself, and the transport failure. Each is ONE
    // plain sentence in the composer-status line, never the refusal row.
    closeAlreadyClosed: 'Nothing to close: the terminal is back at its prompt.',
    closeAgentWorking: 'Nothing was sent: the agent is working.',
    closeNotSent: 'The Close key was not sent — the connection dropped. Try again.',
    // The ONE plain sentence an unregistered refusal falls back to.
    refusalUnknown: "That didn't go through. Try again.",
    // The screen class is `terminal`
    // but the owner hid the pane. Before this the card drew an empty body and looked blank.
    terminalHidden: 'The terminal is showing a screen. Tap Show terminal to see it.',
    // The first paint after the phone SENT a slash command, before any frame for that send
    // has arrived. `sentWaiting` is the template so the real command text is what the owner reads.
    sentWaiting: (command) => `Sent ${command}. Waiting for the terminal…`,
    // Copy. `closeBusyLabel` is the Close
    // button's own text while the walk is pending; `closePending`/`closeRepeat` are the two status
    // sentences (first tap / repeat tap) with the whole seconds since the Esc went out; `sentWaitingSecs`
    // is the body line (a `sentWaiting` with the elapsed seconds); `interruptLater` explains why
    // Interrupt is disabled before Close has read "Still open".
    closeBusyLabel: 'Closing…',
    closePending: (secs) => `Esc sent — waiting for the terminal (${secs} s)`,
    closeRepeat: (secs) => `Still waiting for the terminal — the Esc was sent ${secs} s ago.`,
    sentWaitingSecs: (command, secs) => `Sent ${command}. Waiting for the terminal… ${secs} s`,
    interruptLater: 'Interrupt becomes available if Close does not close the screen.',
  });
  const sgr = Object.freeze([
    Object.freeze([1, 'sgr-b']), Object.freeze([2, 'sgr-d']), Object.freeze([4, 'sgr-i']),
    Object.freeze([8, 'sgr-u']), Object.freeze([16, 'sgr-inv']), Object.freeze([64, 'sgr-s']),
  ]);
  return Object.freeze({ keys, digits, sgr, copy });
}
const CARD_TABLES = buildTables();

(function exposePhonePrompt(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMPhonePrompt = api;
})(typeof globalThis === 'object' ? globalThis : this, function createModule() {
  // How long a Close tap waits for a frame before it reads "still open". Sized well above a
  // single frame's own latency so there is room
  // for the relay round trip and the mirror's frame cadence.
  const PHONE_PROMPT_CLOSE_SETTLE_MS = 3000;
  // A LAYERED read-only panel consumes Esc in layers — real Claude Code `/config`
  // needs TWO (the first only leaves the panel's search level; the README Esc table). Close
  // therefore repeats its Esc when the settled frame is the SAME read-only panel (`screen`), one Esc per
  // settled frame, bounded to this many Escs in TOTAL per Close tap (never per frame). The bound is a
  // fact about the panel, not a command: the loop stops the moment the class becomes ready/working, and
  // every other case settles `stepped_back` (a different screen) or `still_open`.
  // An AUTOMATIC Esc is sent ONLY into a `screen`-class panel — never into a
  // `prompt` (a menu or an approval box, where Esc answers/declines) or `unknown`. See closeOutcome.
  const PHONE_PROMPT_CLOSE_MAX_ESCS = 3;
  // How long a candidate frame must stand ALONE before the walk is
  // allowed to send its next Esc. SEQ movement alone is not proof the CLI PROCESSED the previous Esc — a
  // panel redraw or a tail repaint moves it too — and a `terminal-tail` frame carries no input seq
  // (server/parts/28-terminal-tail.js `frameOf()`: `seq` is a monotonic FRAME counter), so the phone's
  // strongest write evidence is the Close POST's own `delivered` outcome; this window is what makes it
  // "one Esc per SETTLED frame" rather than one Esc per repaint. Deliberately far below
  // PHONE_PROMPT_CLOSE_SETTLE_MS: it must fire inside the walk's own bound.
  const PHONE_PROMPT_CLOSE_QUIET_MS = 350;
  // The phone never sends two Ctrl-Cs in a row. Mirrors lib/screen-keys.js
  // PHONE_PROMPT_INTERRUPT_REPEAT_MS, which is the server's own refusal window.
  const PHONE_PROMPT_INTERRUPT_REPEAT_MS = 5000;
  // The default is ON in source. The server owns the real switch (CTM_PHONE_PROMPT_INTERRUPT_ENABLED, read
  // through lib/env-flags.js); the phone mirrors the default so the overflow is offered only when
  // the owner-decided route exists at all.
  const PHONE_PROMPT_INTERRUPT_ENABLED = true;
  // The next screen input waits for a frame whose seq moved past the sent one, or this
  // long, whichever comes first. A frame older than the send never settles the tap.
  const PHONE_PROMPT_IN_FRAME_SETTLE_MS = 700;
  // A click is only ever sent when the mirror reports SGR mouse tracking.
  const SGR_ENCODING = 'sgr';
  // The ONE Close intent. The server
  // decides Close itself from the LIVE screen class — ready and working write nothing, anything else
  // writes exactly one Esc — and never consults the weak validator (a redraw can invalidate a
  // pending Close). Its `keys` must be exactly ['esc'].
  const CLOSE_INTENT = 'close';
  // The key envelope carries 1..16 named keys; a far option is refused client-side and
  // the key bar is the fallback.
  const MAX_KEYS_PER_ENVELOPE = 16;

  // The three envelopes whose body must survive the outbox's own normalization (public/m/app.js
  // restoreScreenInputEntry). Named here because this module is the vocabulary for the card and the
  // app seam reads the same list.
  const SCREEN_INPUT_TYPES = Object.freeze(['session.screen_keys', 'session.screen_text', 'session.screen_click']);
  const SCREEN_INPUT_TYPE_SET = Object.freeze(new Set(SCREEN_INPUT_TYPES));

  function isScreenInputType(type) {
    return SCREEN_INPUT_TYPE_SET.has(String(type || ''));
  }

  function asString(value) {
    return value == null ? '' : String(value);
  }

  // The canonical option shape. Every adapter funnels through this, which is exactly what
  // it makes true — three adapters over the same option list produce the same model, and the
  // card's DOM is a pure function of the model.
  //
  // Three structural fields were added here (not beside it) so the terminal-choice menu and
  // the structured question form carry everything their old renderers used, with NO per-provider
  // text matched anywhere:
  //   * `checkbox` — the server's multi-select row marker (the deleted choice card's `checkbox`);
  //   * `checked`  — the DISPLAYED box state (server `checked` folded with the optimistic toggle);
  //   * `freeText` — a row that opens the composer instead of answering straight away;
  //   * `pending` / `disabled` — the two DISPLAY flags the caller folds in from its own outbox state
  //     (this row's toggle is travelling / the outbox will not accept this row right now). They are
  //     display state, never provider text, and every adapter funnels through here like the rest.
  // * `submit` — the server's structural review-submit marker (lib/terminal-choice.js): true
  //     on the one row that submits the answers, so the card draws the emphasis without a comparison;
  //   * `ordinal`  — the number the deleted card drew on a numbered row, taken from the row's `value`
  //     ('' when the surface has none, so the sheet/approval rows stay unchanged);
  // * `className` / `dataset` — the surface's own row classes and option-tap data attribute.
  function normalizeOptions(options) {
    const list = Array.isArray(options) ? options : [];
    return list.map((option) => {
      const raw = option && option.dataset;
      const dataset = {};
      if (raw && typeof raw === 'object') {
        for (const [key, value] of Object.entries(raw)) if (value != null) dataset[asString(key)] = asString(value);
      }
      return {
        id: asString(option && option.id),
        label: asString(option && option.label),
        hint: asString(option && option.hint),
        ordinal: option && option.ordinal != null ? asString(option.ordinal) : '',
        selected: !!(option && option.selected),
        danger: !!(option && option.danger),
        checkbox: !!(option && option.checkbox),
        checked: !!(option && option.checked),
        freeText: !!(option && option.freeText),
        submit: !!(option && option.submit),
        pending: !!(option && option.pending),
        disabled: !!(option && option.disabled),
        className: asString(option && option.className),
        dataset,
      };
    });
  }

  // The question-form shape (rehomed from the deleted question-form renderer). One
  // entry per server `form.questions[]` row; the option list is the funnel above plus each option's
  // own `description`. Nothing here reads provider text — the labels are the server's own strings.
  function normalizeQuestions(questions) {
    const list = Array.isArray(questions) ? questions : [];
    return list.map((question) => ({
      header: asString(question && question.header),
      question: asString(question && question.question),
      multiSelect: !!(question && question.multiSelect),
      options: (Array.isArray(question && question.options) ? question.options : []).map((option) => ({
        label: asString(option && (option.label ?? option.value)),
        description: asString(option && option.description),
      })),
    }));
  }

  // The question-tab strip the server parses (lib/terminal-choice.js extractQuestionFlow):
  // { steps:[{label,answered}], answered, total, review, recap:[{question,answer}], unanswered }.
  // Kept structural: the phone never matches the review's own option labels.
  function normalizeFlow(flow) {
    if (!flow || typeof flow !== 'object') return null;
    const steps = (Array.isArray(flow.steps) ? flow.steps : []).map((step) => ({
      label: asString(step && step.label),
      answered: !!(step && step.answered),
    }));
    const recap = (Array.isArray(flow.recap) ? flow.recap : []).map((entry) => ({
      question: asString(entry && entry.question),
      answer: asString(entry && entry.answer),
    }));
    return {
      steps,
      answered: Math.max(0, Number(flow.answered || 0) || 0),
      total: Math.max(0, Number(flow.total || 0) || 0),
      review: !!flow.review,
      // The server's own structural verdict that the advance's next step is the review (the
      // control row is its normalized 'Submit' row). The phone draws its own constant from this —
      // it never reads the terminal's control label.
      nextIsReview: !!flow.nextIsReview,
      recap,
      unanswered: !!flow.unanswered,
    };
  }

  // The server's unnumbered Next/Submit control row (lib/terminal-choice.js findControlRow).
  // Drawn from its own `label`; never compared against a provider word by the phone.
  function normalizeControl(control) {
    if (!control || typeof control !== 'object') return null;
    return { label: asString(control.label), selected: !!control.selected };
  }

  // The immutable identity of one prompt, used as the outbox de-dup key.
  function promptKey(source, sessionId, identity) {
    return [asString(source), asString(sessionId), asString(identity)].join(':');
  }

  function makePrompt(fields) {
    const prompt = {
      key: asString(fields.key),
      source: asString(fields.source),
      sessionId: asString(fields.sessionId),
      title: asString(fields.title),
      detail: asString(fields.detail),
      options: normalizeOptions(fields.options),
      multiSelect: !!fields.multiSelect,
      input: fields.input || null,
      // The terminal-choice / question-form structure the old renderers read (all structural).
      requiresSubmit: !!fields.requiresSubmit,
      flow: normalizeFlow(fields.flow),
      control: normalizeControl(fields.control),
      questions: normalizeQuestions(fields.questions),
      answerFor: typeof fields.answerFor === 'function' ? fields.answerFor : () => null,
      // The mutable delivery state. The card moves these; the model owns them so the unit test
      // can drive a transition without a DOM.
      state: 'idle',
      pendingOptionId: null,
      outcomeCode: null,
      // The `input_seq` of the last ack this prompt saw, stamped onto the next envelope
      // as `after_input_seq` so a deliberate next tap is never refused `screen_input_repeat`.
      lastInputSeq: null,
      // The WEAK validator of the screen frame the phone is looking at — the server's own
      // `screen.validator` (the class alone, plus the menu rows and highlight for a `prompt`). Every
      // guarded envelope names it as `seen_validator`. Never a whole-viewport fingerprint: churn outside
      // a menu must not refuse a tap for the wrong reason.
      seenValidator: asString(fields.seenValidator),
      terminalAvailable: !!fields.terminalAvailable,
    };
    prompt.setPending = (optionId) => {
      prompt.state = 'pending';
      prompt.pendingOptionId = asString(optionId);
      return prompt;
    };
    prompt.settle = (optionId) => {
      prompt.state = 'settled';
      prompt.pendingOptionId = null;
      prompt.outcomeCode = null;
      if (optionId !== undefined && optionId !== null) prompt.pendingOptionId = null;
      return prompt;
    };
    prompt.refuse = (code) => {
      prompt.state = 'refused';
      prompt.pendingOptionId = null;
      prompt.outcomeCode = asString(code);
      return prompt;
    };
    prompt.rememberAck = (seq) => {
      const value = Number(seq);
      if (Number.isFinite(value)) prompt.lastInputSeq = value;
      return prompt;
    };
    prompt.rememberValidator = (validator) => {
      prompt.seenValidator = asString(validator);
      return prompt;
    };
    return prompt;
  }

  // ── Adapter: approval ────────────────────────────────────────────────────────────────────────
  // Today's approval object is `card.wait`:
  //   { kind:'approval', label, approval:{ requestId, command, description, reason, requester,
  //     expiresAt, respond:{ approve, deny } } }
  // The adapter consumes it as-is; rehomes the renderer, never this shape.
  //
  // The banner and the sheet render their rows through the ONE renderer, so the
  // adapter also carries each row's `className` and the surface's own option-tap `dataset` attribute.
  function fromApprovalWait(waitApproval, options = {}) {
    const wait = waitApproval && typeof waitApproval === 'object' ? waitApproval : {};
    const approval = wait.approval && typeof wait.approval === 'object' ? wait.approval : {};
    const sessionId = asString(wait.sessionId || options.sessionId);
    const requestId = asString(approval.requestId || wait.requestId);
    const respond = approval.respond && typeof approval.respond === 'object' ? approval.respond : {};
    const actionAttr = asString(options.actionAttr);
    const option = (id, label, extra) => ({
      id,
      label,
      hint: '',
      selected: !!extra.selected,
      danger: !!extra.danger,
      className: asString(extra.className),
      dataset: actionAttr ? { [actionAttr]: id } : {},
    });
    const opts = [];
    if (respond.approve === true) opts.push(option('approve', 'Approve', { selected: true, className: 'control-btn approval-primary' }));
    if (respond.deny === true) opts.push(option('deny', 'Deny', { danger: true, className: 'control-btn warn' }));
    const title = asString(wait.label || approval.description || 'Approval needed');
    return makePrompt({
      key: promptKey('approval', sessionId, requestId),
      source: 'approval',
      sessionId,
      title,
      detail: asString(approval.command || approval.description || ''),
      options: opts,
      multiSelect: false,
      input: null,
      terminalAvailable: false,
      answerFor: (optionId) => ({
        envelope: 'approval.respond',
        body: {
          session_id: sessionId,
          approval_id: requestId,
          decision: asString(optionId) === 'deny' ? 'deny' : 'allow',
        },
      }),
    });
  }

  // ── Adapter: terminal choice / question form / resume ────────────────────────────────────────
  // Today's `tail.choice` object (lib/terminal-tail-payload.js): { kind, title, fingerprint,
  // generation, options:[{value,label,description,checkbox,checked,selected,freeText}], form,
  // multiSelect, requiresSubmit, flow, control }. The resume prompt (public/m/app.js
  // renderActiveResumePromptRow) passes the same shape with kind:'resume'.
  //
  // The adapter carries every field the two deleted renderers used — the form's own
  // `questions`, `requiresSubmit`, the `flow` strip/review/recap and the unnumbered `control` row —
  // so prompt-card.js draws every surface from the model alone, and every option field still goes
  // through the ONE `normalizeOptions` funnel above (via makePrompt).
  function fromTerminalChoice(tailChoice, options = {}) {
    const choice = tailChoice && typeof tailChoice === 'object' ? tailChoice : {};
    const sessionId = asString(choice.sessionId || options.sessionId);
    const fingerprint = asString(choice.fingerprint);
    const generation = Math.max(0, Number(choice.generation || 0) || 0);
    const rawOptions = Array.isArray(choice.options) ? choice.options : [];
    const form = choice.form && typeof choice.form === 'object' ? choice.form : null;
    const isForm = !!form;
    const source = isForm ? 'question-form' : asString(choice.kind) === 'resume' ? 'resume' : 'terminal-choice';
    const opts = rawOptions.map((option) => ({
      id: asString(option && (option.value ?? option.id)),
      label: asString(option && (option.label ?? option.value)),
      hint: asString(option && option.description),
      // The deleted card drew the row's own `value` as its number badge and put it in the
      // accessible name, so a numbered row keeps it; the sheet/approval rows carry no ordinal.
      ordinal: asString(option && (option.value ?? option.id)),
      selected: !!(option && option.selected),
      danger: false,
      checkbox: !!(option && option.checkbox),
      checked: !!(option && option.checked),
      freeText: !!(option && option.freeText),
      submit: !!(option && option.submit),
    }));
    const multiSelect = !!choice.multiSelect || rawOptions.some((option) => !!(option && option.checkbox));
    const labelById = new Map(opts.map((option) => [option.id, option.label]));
    return makePrompt({
      key: promptKey('choice', sessionId, [generation, fingerprint].join(':')),
      source,
      sessionId,
      title: asString(choice.title),
      detail: '',
      options: opts,
      multiSelect,
      input: isForm ? { kind: 'text', secret: false } : null,
      terminalAvailable: false,
      requiresSubmit: !!choice.requiresSubmit,
      flow: choice.flow,
      control: choice.control,
      questions: form ? form.questions : [],
      answerFor: (optionId) => ({
        envelope: 'session.select_choice',
        body: {
          session_id: sessionId,
          value: asString(optionId),
          label: labelById.get(asString(optionId)) || '',
          fingerprint,
          ...(generation > 0 ? { generation } : {}),
        },
      }),
    });
  }

  // ── The terminal-choice action identity (rehomed from the deleted choice-card renderer) ──────────
  // The outbox de-dup key the phone has always used: `<sessionId>:<generation>:<fingerprint>`. It is
  // pure identity — no provider text — and private-terminal-choice-actions.js still parses it as the
  // menu key (`<menuKey>:<value>` for a checkbox row), so the bytes of every envelope are unchanged.
  function choiceActionKey(choice) {
    const value = choice && typeof choice === 'object' ? choice : {};
    return [
      asString(value.sessionId),
      Math.max(0, Number(value.generation || 0) || 0),
      asString(value.fingerprint),
    ].join(':');
  }

  // A checkbox row carries its OWN action key (`<menuKey>:<value>`), so two different rows
  // queue independently while a repeat of the same row is still refused.
  function choiceOptionKey(menuKey, value) {
    return `${asString(menuKey)}:${asString(value ?? '')}`;
  }

  // ── The question-form answer builders (rehomed from the deleted question-form renderer) ───
  // A nested builder — the same technique prompt-card.js uses — so the factory's own-line budget is
  // spent on the model's shape, not on these four pure helpers, and every field still funnels through
  // `normalizeQuestions` above.
  function buildFormHelpers() {
    function entriesFor(entries, index) {
      const list = Array.isArray(entries) ? entries : [];
      return list[index] || { chosen: [], other: '' };
    }

    function questionAnswered(question, entry) {
      void question; // the completeness rule is identical for single- and multi-select
      const other = asString(entry && entry.other).trim();
      const chosen = Array.isArray(entry && entry.chosen) ? entry.chosen.filter(Boolean) : [];
      return chosen.length > 0 || other !== '';
    }

    // a single-select value is one option label or the free text; a multi-select value is the
    // selected labels in OPTION ORDER plus at most one free-text part, joined with ", ".
    function questionAnswer(question, entry) {
      const other = asString(entry && entry.other).trim();
      const chosen = Array.isArray(entry && entry.chosen) ? entry.chosen.filter(Boolean) : [];
      const options = Array.isArray(question && question.options) ? question.options : [];
      if (question && question.multiSelect) {
        const ordered = options.map((option) => asString(option && option.label)).filter((label) => chosen.includes(label));
        const extra = chosen.filter((label) => !ordered.includes(label));
        const parts = [...ordered, ...extra];
        if (other) parts.push(other);
        return parts.join(', ');
      }
      if (chosen.length) return asString(chosen[0]);
      return other;
    }

    function answersComplete(questions, entries) {
      const list = Array.isArray(questions) ? questions : [];
      return list.every((question, index) => questionAnswered(question, entriesFor(entries, index)));
    }

    function buildAnswers(questions, entries) {
      const answers = {};
      (Array.isArray(questions) ? questions : []).forEach((question, index) => {
        answers[asString(question && question.question)] = questionAnswer(question, entriesFor(entries, index));
      });
      return answers;
    }
    return { entriesFor, questionAnswered, questionAnswer, answersComplete, buildAnswers };
  }
  const { entriesFor, questionAnswered, questionAnswer, answersComplete, buildAnswers } = buildFormHelpers();

  // ── Adapter: raw screen prompt ───────────────────────────────────────────────────────────────
  // `screenPrompt` is `screen.prompt`: { rows:[{row,text,selected}], selectedRow, block }.
  // `screen` is the whole ScreenWire: { fingerprint, modes:{ appCursor, mouse:{encoding} } }.
  //
  // An option row is answered with ONE `session.screen_click` on the row's first text
  // cell when the mirror reports SGR mouse tracking; otherwise with arrow keys + Enter from the
  // current selected row (one envelope, ≤16 keys — a farther tap is refused client-side and the
  // key bar is the fallback).
  function fromScreenPrompt(screenPrompt, screen, options = {}) {
    const prompt = screenPrompt && typeof screenPrompt === 'object' ? screenPrompt : {};
    const wire = screen && typeof screen === 'object' ? screen : {};
    const sessionId = asString(wire.sessionId || options.sessionId);
    const fingerprint = asString(wire.fingerprint);
    // The frame's own weak validator, echoed verbatim — the phone never re-derives it (one
    // implementation, on the server, is what keeps the two sides from drifting).
    const validator = asString(wire.validator);
    const rows = Array.isArray(prompt.rows) ? prompt.rows : [];
    const selectedRow = Number.isInteger(prompt.selectedRow) ? prompt.selectedRow : null;
    const mouse = (wire.modes && wire.modes.mouse) || {};
    const sgr = asString(mouse.encoding) === SGR_ENCODING;
    // A two-column menu row (/model: "❯ 2. Opus ✔      Opus 5.5 · Best for…") is name + description split by
    // a 2+-space gap, as lib/terminal-choice.js reads it: show the name once, the description as the hint.
    const columns = (row) => asString(row && row.text).trim().split(/\s{2,}/);
    const opts = rows.map((row) => ({
      id: asString(row && row.row),
      label: columns(row)[0] || '',
      hint: columns(row).slice(1).join(' '),
      selected: !!(row && row.selected),
      danger: false,
    }));
    // The first text cell of a row: the first non-space column. A click activates on these CLIs, so
    // the phone only ever clicks a row the detector returned.
    const firstTextCol = (rowId) => {
      const row = rows.find((item) => asString(item && item.row) === asString(rowId));
      const text = asString(row && row.text);
      const col = text.search(/\S/);
      return col < 0 ? 0 : col;
    };
    // The arrow delta from the current selected row to the tapped row, plus Enter. Refused beyond
    // the 16-key envelope, or when no row is known selected (nothing to step from).
    const keysForRow = (rowId) => {
      if (selectedRow === null) return null;
      const target = Number(rowId);
      if (!Number.isInteger(target)) return null;
      const delta = target - selectedRow;
      const count = Math.abs(delta) + 1;
      if (count < 1 || count > MAX_KEYS_PER_ENVELOPE) return null;
      const step = delta < 0 ? 'up' : 'down';
      const keys = [];
      for (let i = 0; i < Math.abs(delta); i += 1) keys.push(step);
      keys.push('enter');
      return keys;
    };
    return makePrompt({
      key: promptKey('screen', sessionId, fingerprint),
      source: 'screen',
      sessionId,
      title: asString(prompt.title || options.title || 'Terminal screen'),
      detail: '',
      options: opts,
      multiSelect: false,
      input: null,
      seenValidator: validator,
      terminalAvailable: rows.length > 0 || !!wire.lines,
      answerFor: (optionId) => {
        const body = { session_id: sessionId, seen_validator: validator };
        if (sgr) {
          return {
            envelope: 'session.screen_click',
            body: { ...body, row: Number(optionId) || 0, col: firstTextCol(optionId) },
          };
        }
        const keys = keysForRow(optionId);
        if (!keys) return null;
        return { envelope: 'session.screen_keys', body: { ...body, keys } };
      },
    });
  }

  // ── Close ───────────────────────────────────────────────────────────────────────────
  // One nested builder, exactly like `buildApi`/`buildFormHelpers` below: the Close/Interrupt
  // envelopes and their settle rule are grouped so their declaration and comment lines do not sit in
  // this factory's own-line budget (tools/function-size-lint.js, through the oss function-size view).
  function buildCloseHelpers() {
    // The Close tap itself: ONE Esc through the guarded `session.screen_keys` path, marked with the ONE
    // Close intent so the server decides it from the LIVE class (ready/working write nothing) instead of
    // comparing validators. The validator still rides along when we know one — it is advisory, and Close
    // is never refused by it — and so does the last ack's `input_seq` when we have one.
    function closeEnvelope(prompt) {
      const body = { session_id: asString(prompt && prompt.sessionId), keys: ['esc'], intent: CLOSE_INTENT };
      const validator = asString(prompt && prompt.seenValidator);
      if (validator) body.seen_validator = validator;
      return { envelope: 'session.screen_keys', body: stampSeq(body, prompt) };
    }

    // Stamp `after_input_seq` from the last ack this prompt saw. Never required, and
    // never invented: absent means "I have not seen an ack".
    function stampSeq(body, prompt) {
      return stampSeqValue(body, prompt && prompt.lastInputSeq);
    }

    // The card keeps the ack's `input_seq` at CARD level, because a screen with no
    // detected menu (a status panel) has no `PhonePrompt` to hang it on — and Close → "Still open" →
    // Interrupt is exactly that path. Every screen envelope the card builds goes through this, so a
    // bare body can never reach the server's step-5b repeat guard without its seq.
    function stampSeqValue(body, seq) {
      // "no ack seen" is null/undefined/'' — never 0. `Number(null)` is 0, so an unguarded coercion
      // would invent `after_input_seq: 0` and the server would treat a first tap as a stale repeat.
      if (seq === null || seq === undefined || seq === '') return { ...body };
      const value = Number(seq);
      if (Number.isInteger(value) && value >= 0) return { ...body, after_input_seq: value };
      return { ...body };
    }

    // The ONE Ctrl-C the phone may send, only from the "More → Interrupt" overflow and only
    // after a Close that read "still open".
    function interruptEnvelope(prompt) {
      const body = { session_id: asString(prompt && prompt.sessionId), keys: ['interrupt'], seen_validator: asString(prompt && prompt.seenValidator) };
      return { envelope: 'session.screen_keys', body: stampSeq(body, prompt) };
    }

    // ── Close settle ──────────────────────────────────────────────────────────────────
    // Read the next frame (or the settle timer's expiry) against the Close tap. Pure — the caller
    // supplies the frame it last saw and the injected clock, so a test drives every outcome with no real
    // timer.
    //   'closed'       — the frame's class is `ready` or `working`: the owner is back at the CLI's own
    //                    prompt, so there is nothing left to answer;
    //   'stepped_back' — the frame's class is a non-ready class that is NOT a read-only `screen` panel
    //                    (`prompt` — a menu or an approval box — or `unknown`): a DIFFERENT interactive
    //                    screen, so the card stays up and shows it and sends nothing;
    //   'escalate'     — a FRESH frame carried the SAME read-only `screen` panel the previous Esc acted
    //                    on, which has redrawn since: the panel is LAYERED (real `/config` needs two
    //                    Escs), so the card sends the NEXT Esc through the same guarded Close path, one
    //                    per settled frame, bounded to `maxEscs` in total;
    //   'still_open'   — no class change: the settle window elapsed with no frame at all (the Esc
    //                    changed nothing) or the bound is spent; Interrupt becomes reachable;
    //   'pending'      — not settled yet (or a frame that is not yet evidence of movement).
    //
    // An automatic Esc is sent ONLY into a read-only `screen` panel.
    // The old rule escalated on ANY unchanged class, so a `prompt`-class screen (a `/model` menu, a
    // permission box) whose Esc closed it and whose successor frame was ALSO `prompt` would take a
    // second, blind Esc into a screen the owner never saw — and on an approval box Esc answers/declines.
    // A `prompt` frame is now `stepped_back`: the card shows it and sends nothing. The real `/config`
    // closes through `screen` → `screen`, a repeat of the same panel class,
    // not through a `prompt` → `screen` peel.
    //
    // Escalation needs a FRESH screen (the frame carries its OWN `screen`
    // object — `freshScreen`), one that has actually moved since the Esc. `fromFrame` separates a real
    // frame from the settle timer's expiry (only a frame can escalate: the timer firing means the screen
    // did NOT redraw, so a further Esc would be blind). A plain frame keeps the retained screen
    // (prompt-card.js onTailFrame) and is not evidence of a change, so it stays `pending`. A repeat of
    // the screen the previous Esc acted on (same frame seq) is likewise not movement. The `screen` class's
    // weak validator is the CONSTANT class string (lib/terminal-screen-wire.js:231), so a validator
    // comparison cannot tell a panel's two levels apart — the frame SEQ can, and it is the one signal
    // that the panel redrew after our Esc; for the classes that DO fold content into the validator
    // (`prompt`/`unknown`) the class gate above already sends them to `stepped_back`.
    //
    // A newer SEQ is NOT proof the CLI PROCESSED that Esc, so the
    // walk waits for two more things before it writes again:
    //   * `escAcked` — the Close POST that carried the previous Esc came back `delivered`
    //     (lib/api/remote-screen-input.js `_writeScreenInput`), i.e. the write REACHED the terminal. The
    //     card remembers it in `state.closeAcked` (prompt-card.js onOutboxResult);
    //   * `quietSettled` — no newer frame has followed for PHONE_PROMPT_CLOSE_QUIET_MS
    //     (prompt-card.js armQuietTimer), so a repaint burst cannot walk the panel with two Escs in
    //     flight at once; that is the "one Esc per SETTLED frame" rule.
    // A frame carrying no input seq cannot prove more than this: the strongest write signal the server
    // actually sends is the POST's own outcome, so it is the one used here.
    // `escCols`/`escRows` are the terminal geometry the
    // previous Esc was written against (the frame in hand at that Esc — see prompt-card.js settleClose).
    // A frame at a DIFFERENT geometry is the phone's own borrow re-wrapping the same panel, not a peeled
    // layer: it reads `resized` (not movement, never escalates), and a walk whose own settle bound runs
    // out on such a frame (`quietSettled`) settles `still_open` instead of minting another Esc.
    function closeOutcome({ frame, freshScreen = false, frameSeq = null, escSeq = null, escCols = null, escRows = null, baselineValidator, fromFrame = false, escAcked = false, quietSettled = false, escCount = 1, maxEscs = PHONE_PROMPT_CLOSE_MAX_ESCS, elapsedMs, settleMs = PHONE_PROMPT_CLOSE_SETTLE_MS } = {}) {
      const screen = frame && frame.screen && typeof frame.screen === 'object' ? frame.screen : null;
      const interactive = screen && screen.interactive && typeof screen.interactive === 'object' ? screen.interactive : null;
      const screenClass = asString(interactive && interactive.screenClass);
      if (screenClass === 'ready' || screenClass === 'working') return 'closed';
      if (fromFrame) {
        // Only a frame that CARRIES its own screen is evidence the Esc moved the screen.
        if (!freshScreen || !screen || !screenClass) return 'pending';
        // A repeat of the frame the previous Esc acted on is NOT movement — the frame in hand is the one
        // the Esc was sent against (the ack re-reads the frame in hand, and at that instant
        // the newest frame may still be the PRE-Esc one), so it can never settle the walk, whatever its
        // class. Movement is the precondition for every settle below.
        if (!(Number(frameSeq) > Number(escSeq))) return 'pending';
        // An automatic Esc goes ONLY into a read-only `screen` panel: a NEW frame of any
        // other interactive class (`prompt` — a menu or an approval box — or `unknown`) is a step back.
        if (screenClass !== 'screen') return 'stepped_back';
        // A frame rendered at a DIFFERENT terminal
        // geometry than the one the previous Esc was written against is not a peeled layer — the phone's
        // own geometry borrow re-sized the PTY, so the CLI repainted the panel it already had at the new
        // width (the same read-only screen, re-wrapped). It is therefore never movement and never
        // escalates: the walk keeps waiting for a frame at the Esc's own geometry, and only its own
        // settle bound (a `quietSettled` read of such a frame) can end it — as `still_open`, never with
        // the superfluous Esc. Geometry the walk has no record of (a first Esc, or a frame without one)
        // cannot be compared, so the guard passes.
        const frameCols = Number(screen.cols), frameRows = Number(screen.rows);
        // `null`/`undefined` mean "the walk recorded no geometry for its last Esc" — never `0`: the zero
        // column count `Number(null)` would produce is a real width, and would refuse every escalation.
        const escGeometryKnown = escCols !== null && escCols !== undefined && escRows !== null && escRows !== undefined
          && Number.isFinite(Number(escCols)) && Number.isFinite(Number(escRows));
        if (escGeometryKnown && (frameCols !== Number(escCols) || frameRows !== Number(escRows))) return quietSettled === true ? 'still_open' : 'resized';
        // Movement is not enough — the previous Esc must be DELIVERED (its POST answered
        // `delivered`) and the frames must have gone QUIET (no newer frame for
        // PHONE_PROMPT_CLOSE_QUIET_MS). See the header comment above.
        if (escAcked !== true) return 'pending';
        if (quietSettled !== true) return 'pending';
        return Number(escCount) < Number(maxEscs) ? 'escalate' : 'still_open';
      }
      // No frame (the settle timer fired): a moved validator on a still-interactive screen is a step
      // back; otherwise nothing moved inside the window, which is "still open".
      if (screen && asString(screen.validator) !== asString(baselineValidator)) return 'stepped_back';
      return Number(elapsedMs || 0) >= Number(settleMs) ? 'still_open' : 'pending';
    }

    return { closeEnvelope, stampSeq, stampSeqValue, interruptEnvelope, closeOutcome };
  }
  const { closeEnvelope, stampSeq, stampSeqValue, interruptEnvelope, closeOutcome } = buildCloseHelpers();

  // Interrupt is offered ONLY after a Close that read "still open", while the route exists,
  // and never twice inside the repeat window (a repeated Ctrl-C can quit the CLI).
  // Also only once the Close delivery has been ACKNOWLEDGED. The "still open"
  // outcome comes from a client timer, not from the server, so a slow Esc ack would otherwise let the
  // Interrupt be enqueued with no `after_input_seq` and the server's step-5b guard would refuse it as a
  // `screen_input_repeat`. `closeAcked` defaults to true so a caller that passes nothing keeps the
  // pre-fix behaviour; the card passes its own pending-ack flag.
  function canInterrupt({ closeState, closeAcked = true, nowMs = 0, lastInterruptAt = null, enabled = PHONE_PROMPT_INTERRUPT_ENABLED, repeatMs = PHONE_PROMPT_INTERRUPT_REPEAT_MS } = {}) {
    if (!enabled) return false;
    if (asString(closeState) !== 'still_open') return false;
    if (closeAcked !== true) return false;
    if (lastInterruptAt === null || lastInterruptAt === undefined) return true;
    return Number(nowMs) - Number(lastInterruptAt) >= Number(repeatMs);
  }

  // One screen input in flight per session. The next tap waits for a frame whose seq is
  // past the sent one, or PHONE_PROMPT_IN_FRAME_SETTLE_MS — whichever comes first.
  function inputReleased({ sentSeq, lastFrameSeq, sentAt, nowMs, waitMs = PHONE_PROMPT_IN_FRAME_SETTLE_MS } = {}) {
    if (Number.isFinite(Number(lastFrameSeq)) && Number(lastFrameSeq) > Number(sentSeq)) return true;
    return Number(nowMs) - Number(sentAt) >= Number(waitMs);
  }

  // The app seam (public/m/app.js normalizeRemoteOutboxEntry): the shared outbox normalizes an
  // unknown type's body down to `{ session_id }`, so a screen envelope's own fields must be put
  // back from the raw record — the app calls this rather than growing its own copy of the rule.
  // The input-seq rule also rides here: whatever `lastInputSeq` the card remembered stays on the prompt, never on
  // the entry, so a reload cannot resurrect a stale ack.
  function restoreScreenInputEntry(entry, raw) {
    if (!entry || !raw || !isScreenInputType(entry.type)) return entry;
    const body = raw.body && typeof raw.body === 'object' ? raw.body : entry.body;
    entry.body = { ...body };
    if (entry.command && typeof entry.command === 'object') {
      entry.command = Object.freeze({ ...entry.command, body: entry.body });
    }
    return entry;
  }

  // The public surface, built in a nested function for the same own-line reason as buildFormHelpers
  // above (and the same shape prompt-card.js's buildApi uses).
  function buildApi() {
    // The ONE phone trigger decision.
    // It is defined here, inside the builder, so createModule's own-line budget is untouched.
    //
    // SLASH_AUTO_OPEN_WINDOW_MS is the owner-decided window: a slash command sent from THIS phone opens
    // the card once, on the first screen frame that arrives inside it.
    const SLASH_AUTO_OPEN_WINDOW_MS = 120000;
    // The two refused-send codes that re-open the card so the owner can see what the terminal is
    // stuck on. Error codes, not commands, providers or screen phrases.
    const REFUSAL_AUTO_OPEN_CODES = Object.freeze(new Set(['session_waiting_for_approval', 'screen_changed']));
    // The geometry BORROW the card
    // drives while its terminal pane is open. The phone never claims the geometry lease; it asks the
    // server to draw the PTY at the phone's own columns, renewing until the pane goes away. These are
    // pure facts/decisions, so the card's own lifecycle can be unit-tested without a layout engine.
    const SCREEN_GEOMETRY_MIN_COLS = 40;
    const SCREEN_GEOMETRY_MAX_COLS = 100;
    // The renewal cadence — three renewals fit inside the server's 30 s TTL, so a single dropped
    // message is not an expiry, and a phone that vanishes is back at desktop width within 30 s.
    const SCREEN_GEOMETRY_RENEW_MS = 10000;
    // Cols = clamp(floor((pane.clientWidth − grid horizontal padding) / charWidth), 40, 100).
    // `null` when a factor is missing (no layout yet, or a zero char width) — the phone then simply
    // does not borrow, which is the safe direction.
    function phoneCols({ paneWidth, gridPadding = 0, charWidth, min = SCREEN_GEOMETRY_MIN_COLS, max = SCREEN_GEOMETRY_MAX_COLS } = {}) {
      const width = Number(paneWidth);
      const cw = Number(charWidth);
      const inner = width - (Number(gridPadding) || 0);
      if (!Number.isFinite(width) || !Number.isFinite(cw) || cw <= 0 || inner <= 0) return null;
      return Math.max(min, Math.min(max, Math.floor(inner / cw)));
    }
    // The borrow holds while the card is open, the pane is shown and the page is visible — and it
    // STARTS only when the frame is WIDER than the phone can draw (otherwise there is nothing to borrow
    // for).
    //
    // The width test gates the START only. Once the server has redrawn the PTY at
    // the phone's columns the very next frame carries `cols == phone cols`, so re-testing the width on
    // every frame released the borrow, the server restored the desktop width, the following frame was
    // wide again — and the PTY oscillated for as long as the pane stayed open. Passing the LIVE lease in
    // as `borrowing` keeps the pure predicate the single answer: a held borrow is kept whatever
    // `frameCols` says, while the other three facts still end it (hide the pane, close the card, hide the
    // page). `phoneCols` is deliberately NOT re-read while borrowing — the lease is the phone's own width,
    // not the newest frame's.
    // The phone narrows BEFORE the panel draws.
    // A measurable phone width — the clamp `phoneCols` already produces (40..100) — is what tells the
    // width test it has something real to compare against; a null/undefined measurement is NOT zero
    // columns (`Number(null)` is 0, which would "win" against any frame and borrow a width nobody asked
    // for), so it never borrows.
    function isPhoneCols(cols) {
      if (cols === null || cols === undefined) return false;
      const n = Number(cols);
      return Number.isFinite(n) && n >= SCREEN_GEOMETRY_MIN_COLS && n <= SCREEN_GEOMETRY_MAX_COLS;
    }
    function shouldBorrowGeometry({ cardOpen, paneOpen, visible, frameCols, cols, borrowing } = {}) {
      if (cardOpen !== true || paneOpen !== true || visible !== true) return false;
      if (borrowing === true) return true;
      // No frame yet (`frameCols` null/undefined) — with a measurable phone the borrow goes out AT
      // ONCE rather than waiting for the first frame, so the panel is drawn at the phone's width from the
      // start. The server answers `not_borrowed` when the phone is not narrower than the PTY, so an early
      // borrow is safe.
      if (!isPhoneCols(cols)) return false;
      if (frameCols === null || frameCols === undefined) return true;
      const frame = Number(frameCols);
      if (!Number.isFinite(frame)) return false;
      return frame > Number(cols);
    }
    // Pure: given the phone's own facts, say what to do. No DOM, no clock of its own, and no command,
    // provider or screen-text matching anywhere.
    //   'open'   — open the card now (a phone slash send in its window, or a refused send)
    //   'banner' — show the slim "the terminal is showing a screen" banner, never auto-open
    //   'none'   — do nothing
    // The ONE predicate for "this outbox failure code auto-opens the
    // card". `noteRefusal` is called for EVERY outbox failure, so it must gate on this and treat
    // anything else as a no-op (it must not hide the banner nor run the slash-window decision).
    function isRefusalAutoOpen(code) {
      return REFUSAL_AUTO_OPEN_CODES.has(asString(code));
    }
    // The Close refusals that may KEEP the refuse ROW, each verified against the outcome
    // registry. Defined here, inside the builder, for the same reason as the set above (prompt-card.js's
    // createModule is at its 200-own-line cap). `screen_unavailable` is a screen
    // CTM could not read; `session_input_in_flight` is the unsettled previous envelope; and
    // `screen_changed` is an AUTOMATIC escalation Esc refused because the live screen is no longer
    // the panel it was walking — a menu or box the owner has NEVER seen, so the card stays up.
    const CLOSE_REFUSAL_CODES = Object.freeze(['screen_unavailable', 'session_input_in_flight', 'screen_changed']);
    function isCloseRefusal(code, registry) {
      const key = asString(code);
      const reg = registry || (typeof globalThis !== 'undefined' && globalThis.CTMRemoteOutcomeCodes) || null;
      if (!key || CLOSE_REFUSAL_CODES.indexOf(key) === -1) return false;
      return !!(reg && typeof reg.specFor === 'function' && reg.specFor(key));
    }
    function openDecision(options = {}) {
      if (options.cardOpen === true) return 'none'; // the owner owns it once it is open: no trigger closes or steals it
      // A WORKING turn raises nothing. Its class is `working`, so the frame is not evidence of
      // an interactive screen — the banner stays down and the 120 s slash window never spends itself on
      // it (a turn the owner just started must not pop a card over the terminal).
      if (asString(options.screenClass) === 'working') return 'none';
      if (isRefusalAutoOpen(options.refusalCode)) return 'open';
      const sentAt = Number(options.slashSentAt) || 0;
      const nowMs = Number(options.nowMs) || 0;
      if (sentAt > 0 && nowMs >= sentAt && nowMs - sentAt <= SLASH_AUTO_OPEN_WINDOW_MS) {
        // One open per send: once the card was opened for this exact send, a later frame in the window
        // neither re-opens it nor degrades to a banner — the phone already answered this send.
        if (Number(options.lastAutoOpenedFor) !== sentAt) return 'open';
        // The idle-exit reflex closed this send's own auto-opened card
        // because no screen had shown yet — and a REAL screen has since arrived inside the same window
        // (a panel that drew later than the settle bound; the CLI can be slow to answer). Re-open
        // exactly ONCE. Only the reflex's own close licenses it (`idleExitedFor`, which the trigger
        // sets at the close and clears on the next open), and `interactiveActive` is true only for a
        // non-`ready`/`working` class — so no plain frame ever flaps the card back up.
        return Number(options.idleExitedFor) === sentAt && options.interactiveActive === true ? 'open' : 'none';
      }
      // A screen the phone did not trigger is a banner only, never an auto-open.
      return options.interactiveActive === true ? 'banner' : 'none';
    }
    // An auto-opened slash-send card
    // must not sit on "Sent <cmd>. Waiting for the terminal…" for ever. When the phone sent a slash
    // command and NO interactive screen ever followed it, the card has nothing to show and — once the
    // send has SETTLED (PHONE_PROMPT_CLOSE_SETTLE_MS, the Close settle constant, so a real panel
    // still on its way inside the bound is never cut off) — it closes. Facts only; no command, provider
    // or screen phrase anywhere.
    function slashCardIdleExit({ slashSend = false, sawScreen = false, elapsedMs = 0, settleMs = PHONE_PROMPT_CLOSE_SETTLE_MS } = {}) {
      if (slashSend !== true || sawScreen === true) return false;
      return Number(elapsedMs) >= Number(settleMs);
    }
    // The card was opened by a slash command the
    // phone SENT and no frame newer than that send has arrived. Facts only — the open reason, the command,
    // whether a class that cannot be the pre-send composer has been seen — and the owner's window (the
    // SAME window the trigger machine auto-opens inside), so a command that leaves no screen never leaves
    // the card waiting for ever. Moved out of prompt-card.js so the foot and the wait ticker
    // (both in public/m/prompt-card-feedback.js) can ask the same question the card's body asks.
    function awaitingSentFrame({ open, reason, slashCommand, sawSendLanded, sentAtMs = 0, nowMs = 0, windowMs = SLASH_AUTO_OPEN_WINDOW_MS } = {}) {
      if (open !== true || String(reason || '') !== 'slash-send') return false;
      if (!String(slashCommand || '')) return false;
      if (sawSendLanded === true) return false;
      const sentAt = Number(sentAtMs) || 0;
      if (sentAt > 0 && Number(nowMs) - sentAt > Number(windowMs)) return false;
      return true;
    }
    return Object.freeze({
      SLASH_AUTO_OPEN_WINDOW_MS,
      CARD_TABLES,
      awaitingSentFrame,
      openDecision,
      slashCardIdleExit,
      isRefusalAutoOpen,
      isCloseRefusal,
      PHONE_PROMPT_CLOSE_SETTLE_MS,
      PHONE_PROMPT_CLOSE_MAX_ESCS,
      PHONE_PROMPT_CLOSE_QUIET_MS,
      PHONE_PROMPT_INTERRUPT_REPEAT_MS,
      PHONE_PROMPT_INTERRUPT_ENABLED,
      PHONE_PROMPT_IN_FRAME_SETTLE_MS,
      MAX_KEYS_PER_ENVELOPE,
      CLOSE_INTENT,
      SCREEN_INPUT_TYPES,
      isScreenInputType,
      normalizeOptions,
      normalizeQuestions,
      normalizeFlow,
      normalizeControl,
      fromApprovalWait,
      fromTerminalChoice,
      fromScreenPrompt,
      choiceActionKey,
      choiceOptionKey,
      questionAnswered,
      questionAnswer,
      answersComplete,
      buildAnswers,
      closeEnvelope,
      interruptEnvelope,
      stampSeq,
      stampSeqValue,
      closeOutcome,
      canInterrupt,
      inputReleased,
      restoreScreenInputEntry,
      SCREEN_GEOMETRY_MIN_COLS,
      SCREEN_GEOMETRY_MAX_COLS,
      SCREEN_GEOMETRY_RENEW_MS,
      phoneCols,
      shouldBorrowGeometry,
    });
  }
  const api = buildApi();
  return api;
});

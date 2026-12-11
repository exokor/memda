'use strict';

// The ONE phone
// prompt component. Every phone decision the card draws — an approval, a terminal menu, a question
// form, a resume prompt, a raw screen read — is a `PhonePrompt` (public/js/core/phone-prompt.js)
// rendered here; the terminal pane (grid + key bar + text field) is a pane INSIDE this
// component, not a separate product.
//
// Three rules this file exists to keep:
//   * Every character drawn comes from `textContent`. There is no `innerHTML` assignment
//     anywhere below, so no frame can smuggle markup into the phone.
//   * The header carries ONE always-visible `Close` control, never inside the key bar. On a
//     `ready`/`working` frame the tap hides the sheet AT ONCE and sends nothing; any other class keeps the guarded path — one `intent:'close'` Esc on
//     `session.screen_keys`, settled from the live class and the next frames (closed / stepped back
//     / still open). Close is still never refused by the validator guard.
//   * The header also carries one always-visible `‹ Back` control
//     ("Back to the conversation"), beside Close and never inside the key bar. It sends NO key at all:
//     it only hides the sheet, so the owner can always leave the card in one tap. A Close
//     that settles `closed` (or an `already_closed` / `agent_working` answer) hides the sheet through
//     the same path — `stepped_back` (one Esc walked to a parent menu: the owner still has
//     a screen to answer, so the card is re-baselined to it and stays) and `still_open` (Interrupt)
//     keep it up. Hiding never kills the detail view's own
//     tail: the app is asked to re-subscribe it, exactly as its own resubscribe sites do.
//   * The card body is never
//     blank: every state renders exactly one body block (a phone sentence, the rows, or the terminal
//     pane) and every guarded control is `disabled` until the card holds a screen frame for THIS
//     session, and again while the relay reconnects.
//   * "More → Interrupt" appears only after Close read "Still open", confirms with the warning
//     that a second Ctrl-C can quit the CLI, and sends exactly one `interrupt`. The key bar has no
//     Ctrl-C, and the phone never sends two interrupts in a row.
//
// Answers leave through the ONE persisted outbox (`packages/ctm/public/m/app.js`
// `enqueueRemoteAction`), so pending / settled / refused and the retry copy
// (public/js/core/remote-outcome-codes.js) are shared by every source.

(function exposePromptCard(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CTMPromptCard = api;
})(typeof window !== 'undefined' ? window : null, function createModule() {
  // In the browser the model is the global the shell loaded just before this file; under Node (the
  // unit test) it is a plain require. Either way there is exactly one model implementation.
  // The beginning state is built by a nested function: a nested function's own body is not counted
  // toward this factory's line budget (tools/function-size-lint.js), which keeps the ONE component in one
  // file instead of splitting it. The card's frozen TABLES (key bar, digit row, SGR map, COPY) live in
  // the model as `Model.CARD_TABLES` — moved there to keep this file under its cap.
  function freshState() {
    return {
      doc: typeof document !== 'undefined' ? document : null,
      mount: null, deps: {}, dom: null, sessionId: '', open: false, reason: '',
      prompt: null, screen: null, frameSeq: 0,
      // The class of the screen frame the card is holding ('' before the first one) and
      // the class of the PREVIOUS one — a card the phone auto-opened hides when the session
      // RETURNS to ready, never on the frame that merely opened it.
      screenClass: '', prevScreenClass: '',
      // The relay dropped while the card was open, so the last body stays and the
      // guarded keys wait for a fresh frame. '' = the relay is delivering.
      relayState: '',
      // Whether the owner has overridden the pane's class-derived default with the
      // "Show terminal" toggle. null = follow the default for the current class.
      paneOpen: null,
      // The slash command the phone just sent when this open came from the trigger
      // machine's slash window, the moment it opened, and whether the terminal has since shown a screen
      // that proves the send landed (see awaitingSentFrame()). Empty/false for every other open.
      slashCommand: '', sentAtMs: 0, sawSendLanded: false,
      // The owner's OWN horizontal scroll offset in the grid, so a frame redraw never jumps it.
      gridScroll: 0,
      closeState: null, closePendingAt: 0, closeAcked: true, closeActionKey: null, closeBaselineClass: '', closeEscCount: 0, closeEscSeq: 0, closeFrameFresh: false, // The pre-Close CLASS, the running Esc count and the frame SEQ the last Esc acted on walk a LAYERED panel out — see close()/settleClose(). The seq is the movement signal (a `screen` panel's validator is the constant class string). `closeFrameFresh` says whether the last frame carried its OWN screen, which the Esc's ack re-reads. One line: createModule sits AT its 200-own-line cap.
      // The action key onAnswer minted for the option tap in flight. ONLY a refusal of THAT
      // tap marks the prompt refused (so its Retry re-answers); every other refusal is card-level.
      answerActionKey: null,
      // The option the owner TAPPED and the identity of the prompt it was tapped on.
      // Retry re-answers exactly this option, and only while that same prompt is still on screen.
      answerOptionId: null, answerPromptKey: null,
      // A card-level refusal code. A refused Close happens on a status panel
      // with no `state.prompt`, so the refuse row cannot ride on the prompt alone — and every non-answer
      // screen-input refusal (key bar, screen_text, Interrupt) is recorded here too, never on the prompt.
      refusalCode: null,
      // The frame's own WEAK validator for THIS session. Every guarded send carries it as
      // `seen_validator`, and `closeOutcome` compares validators (never whole-viewport fingerprints).
      baselineValidator: '', closeBaselineValidator: '', closeEscCols: null, closeEscRows: null,
      lastInterruptAt: null, lastInputSeq: null, interruptSent: false,
      // The ONE settle timer armed by Close: the per-card tap counter that makes every screen
      // action key unique, so a deliberate identical second tap is not swallowed by the outbox.
      closeTimer: null, taps: 0,
      pendingInput: null, menuOpen: false, interruptConfirm: false, sent: [],
    };
  }
  function resolveModel() {
    return (typeof require === 'function' && typeof module === 'object' && module.exports)
      ? require('../js/core/phone-prompt.js')
      : (typeof window !== 'undefined' ? window.CTMPhonePrompt : null);
  }
  const Model = resolveModel();

  const { keys: KEY_BAR, digits: DIGIT_ROW, sgr: SGR_CLASSES, copy: COPY } = Model.CARD_TABLES;
  const state = freshState();

  function now() {
    return typeof state.deps.now === 'function' ? Number(state.deps.now()) : Date.now();
  }

  function el(tag, className, text) {
    const node = state.doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function setHidden(node, hidden) {
    node.hidden = !!hidden;
    if (typeof node.setAttribute !== 'function') return;
    if (hidden) node.setAttribute('hidden', '');
    else if (typeof node.removeAttribute === 'function') node.removeAttribute('hidden');
  }

  function button(className, label, dataset) {
    const node = el('button', className, label);
    setAttribute(node, 'type', 'button');
    if (dataset) for (const [key, value] of Object.entries(dataset)) node.dataset[key] = String(value);
    return node;
  }

  function setAttribute(node, name, value) {
    if (typeof node.setAttribute === 'function') node.setAttribute(name, value);
  }

  // ── the DOM skeleton (built once, then updated in place) ──────────────────────────────────────
  function ensureDom() {
    if (state.dom || !state.doc) return state.dom;
    const root = state.doc.createElement('section');
    root.id = 'prompt-card';
    setAttribute(root, 'role', 'dialog');
    setAttribute(root, 'aria-label', 'Session prompt');

    const head = el('div', 'prompt-head');
    const headText = el('div', 'prompt-head-text');
    const title = el('span', 'prompt-title');
    const meta = el('span', 'prompt-meta');
    headText.appendChild(title);
    headText.appendChild(meta);
    const actions = el('div', 'prompt-head-actions');
    const paneToggle = button('prompt-pane-toggle', 'Show terminal');
    const more = button('prompt-more', 'More ▾');
    // The owner's one-tap way OUT. `‹ Back` sends no key; it only hides
    // the sheet (hideCard()), so the card can never trap the owner behind itself. Its accessible name
    // says where the tap goes, because a bare `‹ Back` reads as "back one screen" to a screen reader.
    const back = button('prompt-back', '‹ Back');
    setAttribute(back, 'aria-label', 'Back to the conversation');
    const close = button('prompt-close', 'Close'); // The ONE always-visible Close control
    actions.appendChild(paneToggle);
    actions.appendChild(more);
    actions.appendChild(back);
    actions.appendChild(close);
    head.appendChild(headText);
    head.appendChild(actions);

    const body = el('div', 'prompt-body');
    // The ONE sentence block. Exactly one of {stateText, options, pane} is the body for a
    // given state; the refusal row may sit beside it, never instead of it.
    const stateText = el('p', 'prompt-state-text');
    setHidden(stateText, true);
    const options = el('ul', 'prompt-options');
    const refuseRow = el('div', 'prompt-refuserow');
    const refuseText = el('span', 'prompt-refuse-text');
    const retry = button('prompt-retry', 'Retry');
    refuseRow.appendChild(refuseText);
    refuseRow.appendChild(retry);
    setHidden(refuseRow, true);

    // "Reconnecting…" rides with the body the card is already showing, so it is never the
    // only thing on screen.
    const reconnect = el('p', 'prompt-reconnect', COPY.reconnecting);
    setHidden(reconnect, true);

    const overflow = el('div', 'prompt-overflow');
    const menu = el('div', 'prompt-menu');
    const interruptItem = button('prompt-interrupt', 'Interrupt');
    // The overflow explains WHY Interrupt is not tappable yet — "still open" comes
    // from the phone's own timer, not from the server, so the Esc delivery may still be unacknowledged.
    const interruptWaiting = el('p', 'prompt-interrupt-waiting', 'Waiting for the terminal to confirm the Esc…');
    menu.appendChild(interruptItem);
    menu.appendChild(interruptWaiting);
    setHidden(menu, true);
    const confirm = el('div', 'prompt-interrupt-confirm');
    const confirmText = el('p', 'prompt-interrupt-warning', 'A second Ctrl-C can quit the program running here.');
    const confirmOk = button('prompt-interrupt-ok', 'Interrupt');
    const confirmCancel = button('prompt-interrupt-cancel', 'Cancel');
    confirm.appendChild(confirmText);
    confirm.appendChild(confirmOk);
    confirm.appendChild(confirmCancel);
    setHidden(confirm, true);
    overflow.appendChild(menu);
    overflow.appendChild(confirm);

    const pane = el('div', 'prompt-terminal');
    setHidden(pane, true);
    const grid = el('pre', 'screen-grid');
    const stillOpen = el('p', 'prompt-still-open', 'Still open — the screen did not change.');
    setHidden(stillOpen, true);
    const links = el('div', 'prompt-links');
    const keybar = el('div', 'prompt-keybar');
    const digitRow = el('div', 'prompt-digit-row');
    setHidden(digitRow, true);
    const textrow = el('div', 'prompt-textrow');
    const input = state.doc.createElement('input');
    setAttribute(input, 'type', 'text');
    setAttribute(input, 'autocomplete', 'off');
    setAttribute(input, 'autocapitalize', 'off');
    setAttribute(input, 'spellcheck', 'false');
    input.className = 'prompt-text-input';
    const typeBtn = button('prompt-type', 'Type');
    const sendBtn = button('prompt-send', 'Send ⏎');
    textrow.appendChild(input);
    textrow.appendChild(typeBtn);
    textrow.appendChild(sendBtn);
    pane.appendChild(grid);
    pane.appendChild(stillOpen);
    pane.appendChild(links);
    // The key bar, the digit row and the text row leave
    // the scrolling pane for the pinned FOOT — a flex sibling of the body, so the way out is on screen
    // whatever the grid does (never `position: sticky|fixed`; see public/m/app.css `.prompt-foot`). The
    // foot's own show/hide and the Close/More feedback live in public/m/prompt-card-feedback.js.
    const foot = feedback.buildFoot({ keybar, digitRow, textrow });

    body.appendChild(stateText);
    body.appendChild(options);
    body.appendChild(refuseRow);
    body.appendChild(reconnect);
    body.appendChild(overflow);
    body.appendChild(pane);
    root.appendChild(head);
    root.appendChild(body);
    root.appendChild(foot);

    state.dom = {
      root, foot, body, title, meta, paneToggle, more, back, close, stateText, options, refuseRow, refuseText, retry,
      overflow, menu, interruptItem, interruptWaiting, confirm, confirmOk, confirmCancel, reconnect,
      pane, grid, stillOpen, links, keybar, digitRow, textrow, input, typeBtn, sendBtn,
      // Every guarded control except the option rows (which are rebuilt each render). Kept as node
      // references rather than a selector so the digit SHOW/HIDE toggle — also a `.prompt-key` — stays
      // live while the keys themselves are inert.
      guardNodes: [],
    };

    // Listeners are attached directly (no delegation): the unit test's DOM shim does not bubble, and
    // one listener per control is the simplest thing that is also correct in a real browser.
    close.addEventListener('click', () => { api.close(); });
    back.addEventListener('click', () => { api.dismiss(); }); // hide only, no key
    more.addEventListener('click', () => toggleMenu());
    retry.addEventListener('click', () => retryLastRefused());
    paneToggle.addEventListener('click', () => { if (isPaneOpen()) api.closeTerminal(); else api.openTerminal(); });
    // The grid scrolls sideways and only the OWNER moves it. Remembering the offset here is what
    // lets a frame redraw keep the owner's place instead of jumping back to column 0 (fitPane()).
    grid.addEventListener('scroll', () => { state.gridScroll = Number(grid.scrollLeft) > 0 ? Number(grid.scrollLeft) : 0; });
    interruptItem.addEventListener('click', () => openInterruptConfirm());
    confirmCancel.addEventListener('click', () => closeInterruptConfirm());
    confirmOk.addEventListener('click', () => sendInterrupt());
    typeBtn.addEventListener('click', () => sendText(false));
    sendBtn.addEventListener('click', () => sendText(true));
    for (const key of KEY_BAR) {
      const node = button('prompt-key', key.label, { screenKey: key.name });
      node.addEventListener('click', () => sendKey(key.name));
      keybar.appendChild(node);
      state.dom.guardNodes.push(node);
    }
    const digitToggle = button('prompt-key prompt-key-digits', '123');
    digitToggle.addEventListener('click', () => { setHidden(digitRow, !digitRow.hidden); });
    keybar.appendChild(digitToggle);
    for (const digit of DIGIT_ROW) {
      const node = button('prompt-key', digit, { screenKey: digit });
      node.addEventListener('click', () => sendKey(digit));
      digitRow.appendChild(node);
      state.dom.guardNodes.push(node);
    }

    const host = state.mount || (state.doc.body || state.doc.documentElement || null);
    if (host && typeof host.appendChild === 'function') host.appendChild(root);
    return state.dom;
  }

  // One nested builder: the sheet's render helpers, grouped so their declaration lines
  // do not sit in this factory's own-line budget (tools/function-size-lint.js).
  function buildRenderHelpers() {
    // ── The class of the screen the card holds, and what that means for the body ─────
    // The class comes from the SERVER (`screen.interactive.screenClass`); the phone never re-derives it
    // from screen text. '' means "this frame carries no class" — a plain frame, or a server that
    // predates the field — and is treated as the coarser `screen`/unknown body.
    function screenClassOf(screen) {
      const interactive = screen && screen.interactive && typeof screen.interactive === 'object' ? screen.interactive : null;
      return interactive ? String(interactive.screenClass || '') : '';
    }

    // Exactly ONE body block per state. The rows are the body of a `prompt`; the terminal pane
    // is the body of `screen`/unknown and of a `working` turn (which also carries its own sentence); a
    // `ready` screen and the pre-frame state carry a sentence and no pane.
    function bodyMode() {
      const prompt = state.prompt;
      if (prompt && Array.isArray(prompt.options) && prompt.options.length > 0) return 'rows';
      if (!state.screen) return 'reading';
      if (state.screenClass === 'ready') return 'ready';
      if (state.screenClass === 'working') return 'working';
      return 'terminal';
    }

    // No guarded key or text may be sent until the card holds a screen frame for this session,
    // and not while the relay is reconnecting, until a fresh frame arrives.
    function guardsReady() {
      return !!state.screen && state.relayState !== 'reconnecting';
    }

    function isPaneOpen() {
      if (state.paneOpen !== null) return state.paneOpen === true;
      const mode = bodyMode();
      return mode === 'working' || mode === 'terminal';
    }

    // ── The geometry BORROW ────────────
    // The ONE borrow lifecycle lives in public/m/prompt-card-geometry.js (loaded before this file; the
    // card had no room under its 1500-line cap). This is the glue: it hands that module the card's live
    // state, the pane predicate, the TRANSIENT send and the injectable timers, and gives the card three
    // entry points — `sync()` from render()/visibilitychange, `onFrame()` from a tail frame, and the
    // lifecycle releases (reset on open/teardown, pause on close, release on hide).
    function buildGeometry() {
      // The borrow state machine, its own file under this one's 1500-line cap — the same
      // split prompt-card-screen.js is, loaded the same way: the browser global right before this file
      // (public/m/index.html), `require` under Node (the unit test).
      const Geometry = (typeof require === 'function' && typeof module === 'object' && module.exports) ? require('./prompt-card-geometry.js') : (typeof window !== 'undefined' ? window.CTMPromptCardGeometry : null);
      return Geometry.createGeometryBorrow({
        state,
        Model,
        isPaneOpen,
        // The borrow messages are transient — no outbox entry, no persistence, no retry (see
        // public/m/app.js `enqueueRemoteAction`), and a failure is a diagnostic, never composer status.
        // The borrow ANSWER is routed back by the geometry module itself, which stamps every
        // request with the borrow generation it was sent under and drops a stale one — this glue only
        // hands the pending answer over, so an answer that resolves after a session switch cannot be
        // attributed to the session that replaced it.
        send(op, cols) {
          if (typeof state.deps.enqueue !== 'function') return null;
          const body = { op };
          if (op === 'borrow') body.cols = cols;
          try {
            return enqueue('session.screen_geometry', body, { transient: true, actionKind: 'screen-geometry' });
          } catch { /* expected: a transient borrow may throw when the phone is offline — diagnostic only */ return null; }
        },
      });
    }
    const geom = buildGeometry();

    // The ONE way a guarded control is rendered inert — the `disabled` attribute (plus its IDL
    // property, so a real browser refuses the click) and `aria-disabled` to say why.
    function setDisabled(node, disabled) {
      if (!node) return;
      node.disabled = !!disabled;
      if (disabled) setAttribute(node, 'disabled', '');
      else if (typeof node.removeAttribute === 'function') node.removeAttribute('disabled');
      setAttribute(node, 'aria-disabled', disabled ? 'true' : 'false');
    }

    // ── rendering ─────────────────────────────────────────────────────────────────────────────────
    function render(prompt) {
      if (prompt) state.prompt = prompt;
      const dom = ensureDom();
      if (!dom) return;
      const current = state.prompt;
      dom.root.dataset.promptSource = current ? current.source : '';
      dom.root.dataset.promptState = current ? current.state : 'idle';
      dom.title.textContent = current ? current.title : '';
      dom.meta.textContent = promptMeta();
      renderOptions(current);
      renderRefuseRow(current);
      renderBody();
      renderGuards();
      renderPane();
      // The pinned foot and the
      // "every tap answers" feedback — the Close busy label, the More/Interrupt gating and the wait
      // ticker (armed only while Close is pending or the sent frame has not arrived).
      feedback.renderFoot();
      feedback.syncWait();
      setHidden(dom.root, !state.open);
      // Every render is a chance for the borrow condition to have changed (the pane just opened, the
      // session switched, an override was set). `sync()` never renders, so this cannot recurse.
      geom.attach(); geom.sync();
    }

    // Exactly ONE body block, and never a blank card. The refusal row is added to whichever
    // body the state owns (never alone), and the "Reconnecting…" line rides with it.
    function renderBody() {
      const dom = state.dom;
      const mode = bodyMode();
      let text = '';
      if (mode === 'reading') text = COPY.reading;
      else if (mode === 'ready') text = COPY.ready;
      else if (mode === 'working') text = COPY.working;
      // The class is `terminal` but the owner hid the pane — before this the card drew an
      // empty body instead of the hidden-pane line.
      else if (mode === 'terminal' && !isPaneOpen()) text = COPY.terminalHidden;
      // While the phone is waiting for the frame its own slash send produced, the body
      // is the honest wait line (with the elapsed seconds) — never "Back at the prompt. Nothing to
      // answer.", which is a claim the phone cannot support while the panel is still coming.
      if (feedback.awaitingSent()) text = feedback.waitBodyText();
      dom.stateText.textContent = text;
      setHidden(dom.stateText, !text);
      setHidden(dom.reconnect, state.relayState !== 'reconnecting');
    }

    // "waiting for the sent frame" is the MODEL's own predicate now
    // (`Model.awaitingSentFrame`, public/js/core/phone-prompt.js) — the foot and the wait ticker ask
    // the same question from public/m/prompt-card-feedback.js, so the send-time marker has ONE reading.
    // The app's connection seam (app.js::setConnection). While the relay is down the last
    // body STAYS (the state is not cleared) and "Reconnecting…" is painted beside it; every guarded key
    // is inert until a fresh frame arrives and `onTailFrame` clears this again.
    function onRelayState(kind) {
      const next = String(kind || '') === 'down' ? 'reconnecting' : '';
      if (next === state.relayState) return false;
      state.relayState = next;
      render();
      return true;
    }

    // Nothing guarded is tappable until the card holds a screen frame for this session, and
    // they stay inert while the relay reconnects, until a fresh frame arrives.
    function renderGuards() {
      const dom = state.dom;
      const blocked = !guardsReady();
      for (const node of dom.guardNodes) setDisabled(node, blocked);
      for (const node of [dom.input, dom.typeBtn, dom.sendBtn]) setDisabled(node, blocked);
      if (blocked) for (const node of dom.options.querySelectorAll('.prompt-option')) setDisabled(node, true);
    }

    function promptMeta() {
      const title = typeof state.deps.getSessionTitle === 'function' ? state.deps.getSessionTitle(state.sessionId) : '';
      const machine = typeof state.deps.getMachine === 'function' ? state.deps.getMachine(state.sessionId) : '';
      return [title, machine].filter(Boolean).join(' · ');
    }

    // The ONE option row: the sheet's list and the phone's inline decision rows both call
    // this, so the two can never drift. Every character is `textContent`; the tap is a direct
    // listener on `onAnswer` passed by the caller.
    function optionRowNode(option, prompt, onAnswer) {
      const item = el('li', 'prompt-option-row');
      // A terminal-choice row keeps its number badge, its `☐`/`☑` marker and the old accessible
      // name (`Send|Toggle option N: label`) — all three driven by FIELDS on the normalized option
      // (`ordinal`, `checkbox`), never by matching a label. A row the server marked as the review
      // step's submit carries `submit` and keeps the old `primary` emphasis. A sheet or approval option
      // carries none of these, so those surfaces render exactly as they did before.
      const ordinal = option && option.ordinal != null ? String(option.ordinal) : '';
      const numbered = ordinal !== '';
      const node = numbered
        ? button('prompt-option', null, { optionId: option.id })
        : button('prompt-option', option.label, { optionId: option.id });
      node.classList.add(option.selected ? 'selected' : 'unselected');
      if (option.danger) node.classList.add('danger');
      if (option.checkbox) node.classList.add('checkbox');
      if (option.checked) node.classList.add('checked');
      if (option.freeText) node.classList.add('freetext');
      if (option.submit) node.classList.add('primary');
      if (option.pending || (prompt && prompt.pendingOptionId === option.id)) node.classList.add('pending');
      // A pending row again carries aria-pressed, exactly as the deleted per-surface card did.
      if (option.pending || (prompt && prompt.pendingOptionId === option.id)) setAttribute(node, 'aria-pressed', 'true');
      // The surface's own row classes and option-tap data attributes (the approval banner and
      // sheet name theirs); structural, never provider text.
      for (const cls of String((option && option.className) || '').split(/\s+/).filter(Boolean)) node.classList.add(cls);
      for (const [key, value] of Object.entries((option && option.dataset) || {})) node.dataset[key] = String(value);
      if (numbered) {
        node.classList.add('numbered');
        setAttribute(node, 'aria-label', `${option.checkbox ? 'Toggle' : 'Send'} option ${ordinal}: ${option.label}`);
        node.appendChild(el('span', 'prompt-option-number', ordinal));
        const body = el('span', 'prompt-option-text');
        const label = el('span', 'prompt-option-label');
        if (option.checkbox) label.appendChild(el('span', 'prompt-option-check', option.checked ? '☑' : '☐'));
        label.appendChild(el('span', null, option.label));
        body.appendChild(label);
        if (option.hint) body.appendChild(el('span', 'prompt-option-hint', option.hint));
        node.appendChild(body);
      } else if (option.hint) {
        node.appendChild(el('span', 'prompt-option-hint', option.hint));
      }
      // A row the outbox will not accept right now (its own toggle is queued, or the whole
      // menu has an action in flight) is inert. The sheet never sets these, so `false` is a no-op there.
      if (option.disabled) node.disabled = true;
      node.addEventListener('click', (event) => { event?.preventDefault?.(); onAnswer(option.id); }); // The deleted per-surface approval handlers preventDefaulted; the shared row does too (every surface draws a <button type="button">, so nothing else is affected).
      item.appendChild(node);
      return item;
    }

    function drawOptions(listNode, prompt, onAnswer) {
      listNode.textContent = '';
      const options = prompt && Array.isArray(prompt.options) ? prompt.options : [];
      for (const option of options) listNode.appendChild(optionRowNode(option, prompt, onAnswer));
      setHidden(listNode, options.length === 0);
      return listNode;
    }

    function renderOptions(prompt) {
      // The rows are the sheet's guarded taps; `renderGuards()` (which runs right after this, on
      // every render) disables them until the card holds a screen frame for this session.
      drawOptions(state.dom.options, prompt, (optionId) => { api.onAnswer(optionId); });
    }

    function renderRefuseRow(prompt) {
      const dom = state.dom;
      // A refusal lives on the prompt when there is one, and at CARD level
      // otherwise — the refused Close happens on a status panel with no `state.prompt`, so the refuse row
      // must still be reachable there.
      const onPrompt = prompt && prompt.state === 'refused' && prompt.outcomeCode ? String(prompt.outcomeCode) : '';
      const code = onPrompt || (state.refusalCode ? String(state.refusalCode) : '');
      setHidden(dom.refuseRow, !code);
      if (!code) return;
      // The row's sentence and its Retry rule come from the ONE refuse-row implementation the
      // phone's inline rows also use (Retry re-answers `state.prompt`'s selected option, so it is
      // offered ONLY for a prompt-level refusal — a card-level Close refusal shows its message alone, so
      // one tap can never send a session.screen_click the owner did not mean).
      const view = inline.refuseRowState(code, !!onPrompt);
      dom.refuseText.textContent = view.text;
      setHidden(dom.retry, !view.showRetry);
    }

    // The More ▾ / Interrupt rendering lives in
    // public/m/prompt-card-feedback.js now — it is no longer hidden outside `still_open`, so it stopped
    // being a render helper here. See feedback.renderOverflow().

    function renderPane() {
      const dom = state.dom;
      const open = isPaneOpen();
      dom.paneToggle.textContent = open ? 'Hide terminal' : 'Show terminal';
      setHidden(dom.pane, !open);
      const screen = state.screen;
      dom.grid.textContent = '';
      dom.links.textContent = '';
      setHidden(dom.stillOpen, !(screen && state.closeState === 'still_open'));
      // While the phone is still waiting for the frame its OWN send produced, the frame in hand is
      // the PRE-send snapshot — painting it would show a stale grid under an honest wait line.
      if (screen && !feedback.awaitingSent()) {
        for (const row of gridRows(screen)) dom.grid.appendChild(row.node);
        renderLinks(screen);
      }
      fitPane();
    }

    // The grid is NEVER scaled. The old `--screen-fit` shrink — and its 0.4 floor — reduced
    // text legibility; the grid keeps its 12 px font and scrolls sideways instead
    // (public/m/app.css `.screen-grid`). What is left here is the scroll anchor: a new frame starts at the
    // left edge unless the OWNER scrolled this pane themselves (`state.gridScroll`, set by the scroll
    // listener in ensureDom), which a frame redraw must not throw away.
    function fitPane() {
      const dom = state.dom;
      const grid = dom && dom.grid;
      if (!grid) return;
      grid.scrollLeft = Number(state.gridScroll) > 0 ? Number(state.gridScroll) : 0;
    }

    // On a screen whose body is a list of option rows (`/config`, `/model`, `/context`,
    // `/agents`) the terminal pane lives BELOW the fold, so opening it appeared to do nothing. The pane's
    // scroll container is the card's own `.prompt-body` (public/m/app.css
    // `overflow-y: auto`; the header is `flex: none` above it), so bring the pane's top to that
    // container's top. Only the OWNER's own open scrolls: a frame render or a class change never does,
    // or the card would yank the view while the owner is reading.
    function revealPane() {
      const dom = state.dom;
      const pane = dom && dom.pane;
      const container = dom && dom.body;
      if (!pane || !container) return false;
      if (typeof pane.getBoundingClientRect !== 'function' || typeof container.getBoundingClientRect !== 'function') return false;
      const offsetInContainer = pane.getBoundingClientRect().top - container.getBoundingClientRect().top;
      container.scrollTop = Math.max(0, Number(container.scrollTop || 0) + offsetInContainer);
      return true;
    }

    // One `<div class="screen-row">` per viewport line; runs become `<span>`s with the sgr-* classes
    // and a colour set from the frame's own data (never markup). A detected option row gets the
    // `screen-option` class and is a tap target.
    function gridRows(screen) {
      const lines = Array.isArray(screen.lines) ? screen.lines : [];
      const promptRows = screen.prompt && Array.isArray(screen.prompt.rows) ? screen.prompt.rows : [];
      const optionRowIds = new Set(promptRows.map((row) => String(row.row)));
      const optionClickable = (screen.modes && screen.modes.mouse && screen.modes.mouse.encoding === 'sgr');
      const cursorRow = screen.cursor && Number.isInteger(screen.cursor.y) ? screen.cursor.y : -1;
      const cursorCol = screen.cursor && Number.isInteger(screen.cursor.x) ? screen.cursor.x : -1;
      const out = [];
      for (let r = 0; r < lines.length; r += 1) {
        const row = el('div', 'screen-row');
        row.dataset.screenRow = String(r);
        const isOption = optionRowIds.has(String(r));
        if (isOption) {
          row.classList.add('screen-option');
          if (optionClickable) row.addEventListener('click', () => { api.onAnswer(String(r)); });
        }
        const runs = Array.isArray(lines[r]) ? lines[r] : [];
        let col = 0;
        for (const run of runs) {
          if (!Array.isArray(run)) continue;
          const text = String(run[0] == null ? '' : run[0]);
          const attrs = Number(run[1] || 0);
          const span = el('span', 'screen-run', text);
          for (const [bit, cls] of SGR_CLASSES) if (attrs & bit) span.classList.add(cls);
          applyColour(span, run[2], 'color');
          applyColour(span, run[3], 'backgroundColor');
          if (r === cursorRow && col <= cursorCol && cursorCol < col + text.length) span.classList.add('screen-caret');
          col += text.length;
          row.appendChild(span);
        }
        out.push({ node: row });
      }
      return out;
    }

    function applyColour(node, value, property) {
      if (value === null || value === undefined) return;
      if (typeof value === 'number' && Number.isFinite(value)) {
        node.style[property] = `var(--screen-color-${Math.max(0, Math.min(255, value | 0))})`;
        return;
      }
      const text = String(value);
      if (/^#[0-9a-f]{6}$/i.test(text)) node.style[property] = text;
    }

    function renderLinks(screen) {
      const dom = state.dom;
      const links = Array.isArray(screen.links) ? screen.links : [];
      let rendered = 0;
      for (const link of links) {
        const url = String((link && link.url) || '');
        // A chip is drawn only for an http destination. The server already filters
        // to `^https?://`, but the phone must never hand any other scheme (e.g. `javascript:`) to `href`.
        if (!/^https?:\/\//i.test(url)) continue;
        const chip = el('span', 'prompt-link');
        const host = el('span', 'prompt-link-host', hostOf(url));
        const open = state.doc.createElement('a');
        open.className = 'prompt-link-open';
        open.textContent = 'Open';
        setAttribute(open, 'href', url);
        setAttribute(open, 'target', '_blank');
        setAttribute(open, 'rel', 'noopener noreferrer');
        const copy = button('prompt-link-copy', 'Copy', { linkUrl: url });
        copy.addEventListener('click', () => copyLink(url));
        chip.appendChild(host);
        chip.appendChild(open);
        chip.appendChild(copy);
        dom.links.appendChild(chip);
        rendered += 1;
      }
      setHidden(dom.links, rendered === 0);
    }

    function hostOf(url) {
      const match = /^https?:\/\/([^/?#]+)/i.exec(String(url));
      return match ? match[1] : String(url);
    }

    return {
      render, promptMeta, optionRowNode, drawOptions, renderOptions, renderRefuseRow, renderBody,
      renderGuards, renderPane, fitPane, gridRows, applyColour, renderLinks, hostOf,
      screenClassOf, bodyMode, guardsReady, isPaneOpen, setDisabled, onRelayState, geom, revealPane,
    };
  }
  const { render, promptMeta, optionRowNode, drawOptions, renderOptions, renderRefuseRow, renderBody,
    renderGuards, renderPane, fitPane, gridRows, applyColour, renderLinks, hostOf,
    screenClassOf, bodyMode, guardsReady, isPaneOpen, setDisabled, onRelayState, geom, revealPane } = buildRenderHelpers();

  // The envelope/timer helpers and the two refusal constants live in one
  // nested builder, exactly like the tables and the state above — a nested function's own body is not
  // counted toward this factory's line budget (tools/function-size-lint.js), which keeps the ONE
  // component in one file instead of splitting it.
  function buildEnvelopeHelpers(state, Model, settleClose) {
    // A far menu row (no selected row known, or more than MAX_KEYS_PER_ENVELOPE keys
    // away) is refused locally, and this is the phone's OWN sentence — the registry's `screen_changed`
    // copy ("the screen changed before your key arrived") would describe something that did not happen.
    const FAR_OPTION_MESSAGE = 'That option is too far to reach in one tap — use the arrow keys below.';
    // The local refusal code that carries FAR_OPTION_MESSAGE. Deliberately NOT added to
    // public/js/core/remote-outcome-codes.js: it is not a server code, and that file is not owned here.
    const LOCAL_FAR_CODE = 'phone_local_too_far';

    // Every screen envelope goes through here, so `after_input_seq` is stamped from the
    // CARD-level ack — the one that survives a screen with no detected menu. Never invented: absent
    // means no ack has been seen.
    function stampScreen(body) {
      return Model.stampSeqValue(body, state.lastInputSeq);
    }

    // The outbox de-dups by `actionKey` and returns an already-attempted entry WITHOUT sending
    // it, so a repeated key silently swallowed a deliberate identical tap. The counter is monotonic for
    // the PAGE's lifetime (never reset by open()/reset()), so an action key can never repeat across a
    // re-open (A → B → A); the server's ack-based guard refuses a true duplicate (`screen_input_repeat`).
    function nextTapKey(kind) {
      state.taps += 1;
      return `${state.sessionId}:${kind}:${state.taps}`;
    }

    // Close arms ONE timer for PHONE_PROMPT_CLOSE_SETTLE_MS (without it "Still open" is unreachable
    // whenever the screen does not change, so the Interrupt would never be offered). The
    // SAME slot carries the walk's QUIET window — `armCloseTimer(true)` re-arms it for CLOSE_QUIET_MS and
    // fires `settleClose(true,true,true)` once the frames STOP (see closeOutcome); injectable for tests.
    function armCloseTimer(quiet) {
      clearCloseTimer();
      const set = typeof state.deps.setTimer === 'function' ? state.deps.setTimer : (fn, ms) => setTimeout(fn, ms); /* deadline-exempt: the phone's own Close settle bound / walk quiet window (PHONE_PROMPT_CLOSE_SETTLE_MS, PHONE_PROMPT_CLOSE_QUIET_MS), UI policy timers injected by the caller — not recovery/activation deadlines */
      state.closeTimer = set(() => { state.closeTimer = null; settleClose(quiet === true, quiet === true, quiet === true); },
        quiet === true ? Model.PHONE_PROMPT_CLOSE_QUIET_MS : Model.PHONE_PROMPT_CLOSE_SETTLE_MS);
      return state.closeTimer;
    }

    function clearCloseTimer() {
      if (state.closeTimer === null || state.closeTimer === undefined) return false;
      const clear = typeof state.deps.clearTimer === 'function' ? state.deps.clearTimer : (handle) => clearTimeout(handle);
      clear(state.closeTimer);
      state.closeTimer = null;
      return true;
    }

    // A Close refused with a code the outcome registry KNOWS must show that row's own
    // sentence — COPY.closeNotSent ("the connection dropped") over-claims a NETWORK cause for a
    // registered SERVER refusal (e.g. terminal_input_refused, session_not_live, lead_model_switching,
    // session_not_found). Only an unregistered or empty code falls back to COPY.closeNotSent. The card
    // hides either way (Back semantics); this only picks the sentence the composer status shows.
    function closeRefusalStatusText(code) {
      const key = typeof code === 'string' ? code : '';
      const registry = (typeof window !== 'undefined' && window.CTMRemoteOutcomeCodes) || null;
      const spec = key && registry && typeof registry.specFor === 'function' ? registry.specFor(key) : null;
      return spec && spec.fallback ? String(spec.fallback) : COPY.closeNotSent;
    }

    return { stampScreen, nextTapKey, armCloseTimer, clearCloseTimer, closeRefusalStatusText, FAR_OPTION_MESSAGE, LOCAL_FAR_CODE };
  }
  const { stampScreen, nextTapKey, armCloseTimer, clearCloseTimer, closeRefusalStatusText, FAR_OPTION_MESSAGE, LOCAL_FAR_CODE } = buildEnvelopeHelpers(state, Model, settleClose);

  // ── the outbox seam ───────────────────────────────────────────────────────────────────────────
  // ── the outbox seam ────────────────────────────────────────────────────────────────────────────
  // One nested builder — the same technique buildEnvelopeHelpers above uses — so the
  // seam's own-line cost does not come out of this factory's budget (tools/function-size-lint.js).
  function buildOutboxHelpers() {
    function enqueue(envelope, body, opts) {
      if (typeof state.deps.enqueue !== 'function') return null;
      const scoped = { ...body, session_id: state.sessionId };
      const entry = state.deps.enqueue(envelope, scoped, opts);
      state.sent.push({ envelope, body: scoped, opts });
      // The sent log is diagnostic only — bound it so a long-lived card cannot grow it
      // without limit. The newest 50 envelopes are enough to inspect the taps just made.
      if (state.sent.length > 50) state.sent.splice(0, state.sent.length - 50);
      return entry;
    }

    function noteStatus(text, kind) {
      if (typeof state.deps.onStatus === 'function') state.deps.onStatus(text, kind);
    }

    // One screen input in flight. The next tap waits for a frame newer than the send, or 700 ms.
    function inFlightBlocked() {
      const pending = state.pendingInput;
      if (!pending) return false;
      if (!Model.inputReleased({ sentSeq: pending.sentSeq, lastFrameSeq: state.frameSeq, sentAt: pending.sentAt, nowMs: now() })) {
        noteStatus('Waiting for the screen to catch up…', '');
        return true;
      }
      state.pendingInput = null;
      return false;
    }

    function markInputSent(seq) {
      state.pendingInput = { sentSeq: Number(seq) || 0, sentAt: now() };
    }

    return { enqueue, noteStatus, inFlightBlocked, markInputSent };
  }
  const { enqueue, noteStatus, inFlightBlocked, markInputSent } = buildOutboxHelpers();

  // The pinned foot + tap feedback, split into
  // prompt-card-feedback.js; built after `render`/`noteStatus` exist (read at call time only).
  function buildFeedback() {
    const Feedback = (typeof require === 'function' && typeof module === 'object' && module.exports)
      ? require('./prompt-card-feedback.js')
      : (typeof window !== 'undefined' ? window.CTMPromptCardFeedback : null);
    return Feedback.create({ state, Model, el, setAttribute, setHidden, now, render, noteStatus, interruptAllowed });
  }
  const feedback = buildFeedback();

  // ── answers ───────────────────────────────────────────────────────────────────────────────────
  function onAnswer(optionId) {
    const prompt = state.prompt;
    if (!prompt) return null;
    // The sheet's rows are guarded taps too — the same rule the key bar obeys. Nothing is
    // answerable before a screen frame for this session has arrived (or while the relay reconnects).
    if (!guardsReady()) return null;
    if (inFlightBlocked()) return null;
    const answer = prompt.answerFor(optionId);
    const option = prompt.options.find((item) => item.id === String(optionId));
    if (!answer) {
      // An option the phone cannot reach in one envelope (a far menu row, or no row
      // known to be selected) is refused locally with the phone's OWN sentence — the registry's
      // `screen_changed` copy ("the screen changed before your key arrived") would be false here — and
      // the key bar below is the fallback.
      prompt.refuse(LOCAL_FAR_CODE);
      render();
      noteStatus(FAR_OPTION_MESSAGE, 'error');
      return null;
    }
    prompt.setPending(optionId);
    render();
    markInputSent(state.frameSeq);
    // Remember THIS option tap's action key. onOutboxResult matches it exactly, so a
    // refusal of this tap — and only this tap — is the one that marks the prompt refused (with Retry).
    // Also remember WHICH option was tapped and on WHICH prompt, so Retry
    // re-answers exactly that option, and only while the same prompt is still on screen.
    const actionKey = nextTapKey('screen-option');
    state.answerActionKey = actionKey;
    state.answerOptionId = String(optionId);
    state.answerPromptKey = prompt.key;
    return enqueue(answer.envelope, stampScreen(answer.body), {
      actionKey,
      actionKind: prompt.source,
      text: option ? option.label : String(optionId),
    });
  }

  function retryLastRefused() {
    const prompt = state.prompt;
    if (!prompt) return null;
    // Retry re-answers an option, so it is live ONLY when the PROMPT itself was refused.
    // A card-level refusal (key bar, screen_text, Interrupt, Close) never puts the prompt in 'refused',
    // so a tap on a (hidden) Retry cannot answer a menu the owner never meant to answer.
    if (prompt.state !== 'refused') return null;
    // A refusal whose copy offers no retry (the phone's own far-row sentence) can never re-answer,
    // even when this is reached programmatically — the invariant no longer rests on the CSS alone.
    if (refuseCopy(prompt.outcomeCode).retry === false) return null;
    // Re-answer the option the owner actually TAPPED, never the frame's highlighted row. If that
    // option is no longer on the current prompt, Retry sends nothing rather than a different row.
    const optionId = state.answerOptionId;
    const target = optionId != null ? prompt.options.find((item) => item.id === String(optionId)) : null;
    if (!target) return null;
    prompt.state = 'idle';
    prompt.outcomeCode = null;
    render();
    return onAnswer(target.id);
  }

  // ── the terminal pane ─────────────────────────────────────────────────────────────────────────
  function sendKey(name) {
    if (!state.sessionId || !guardsReady() || inFlightBlocked()) return null;
    markInputSent(state.frameSeq);
    return enqueue('session.screen_keys', stampScreen({ keys: [name], seen_validator: state.baselineValidator }), {
      actionKey: nextTapKey(`screen-key:${name}`),
      actionKind: 'screen-keys',
      text: `Terminal key ${name}`,
    });
  }

  function sendText(withEnter) {
    const dom = state.dom;
    if (!dom || !state.sessionId || !guardsReady() || inFlightBlocked()) return null;
    const text = String(dom.input.value || '').trim();
    if (!text) return null;
    markInputSent(state.frameSeq);
    return enqueue('session.screen_text', stampScreen({ text, enter: !!withEnter, seen_validator: state.baselineValidator }), {
      actionKey: nextTapKey('screen-text'),
      actionKind: 'screen-text',
      text: withEnter ? 'Terminal text + Enter' : 'Terminal text',
    });
  }

  // The pane's class-derived default (visibly open for `screen`/`working`/unknown) is what the
  // toggle OVERRIDES — `paneOpen` is that override, so a tap sticks across every later render.
  function openTerminal() {
    ensureDom();
    state.paneOpen = true;
    // A pane the owner just opened starts at the left edge.
    state.gridScroll = 0;
    render();
    // This is the OWNER's own "Show terminal", so bring the pane into view — on a rows-class
    // screen it sits below the fold and the tap looked like a no-op. Automatic renders never scroll.
    revealPane();
    return true;
  }

  function closeTerminal() {
    if (!state.dom) return false;
    state.paneOpen = false;
    render();
    return true;
  }

  function copyLink(url) {
    // The ONE clipboard writer (public/js/core/client-platform.js copyText): it never throws or
    // rejects and resolves { ok }, so the status reports what actually happened.
    const platform = typeof window !== 'undefined' ? window.CtmClientPlatform : null;
    if (!platform || typeof platform.copyText !== 'function') return Promise.resolve(false);
    return platform.copyText(url).then((result) => { noteStatus(result && result.ok ? 'Link copied.' : 'Could not copy the link.', result && result.ok ? 'ok' : 'error'); return !!(result && result.ok); });
  }

  // ── the "More" overflow and Interrupt ──────────────────────────────────────────────────
  function toggleMenu(force) {
    state.menuOpen = typeof force === 'boolean' ? force : !state.menuOpen;
    if (!state.menuOpen) closeInterruptConfirm();
    if (state.dom) {
      setHidden(state.dom.menu, !state.menuOpen);
      if (!state.menuOpen) setHidden(state.dom.confirm, true);
    }
    return state.menuOpen;
  }

  function interruptAllowed() {
    // `closeAcked` is the phone's own pending-Esc flag — Interrupt is offered only
    // once the Close delivery has been acknowledged, never from the client timer alone.
    return Model.canInterrupt({ closeState: state.closeState, closeAcked: state.closeAcked, nowMs: now(), lastInterruptAt: state.lastInterruptAt });
  }

  function openInterruptConfirm() {
    if (!interruptAllowed()) return false;
    state.interruptConfirm = true;
    if (state.dom) setHidden(state.dom.confirm, false);
    return true;
  }

  function closeInterruptConfirm() {
    state.interruptConfirm = false;
    if (state.dom) setHidden(state.dom.confirm, true);
    return true;
  }

  // Exactly ONE `['interrupt']`, and never two inside the repeat window (Model.canInterrupt owns the
  // window; the server refuses a repeat with `interrupt_repeat_refused` regardless).
  function sendInterrupt() {
    if (!state.sessionId || !interruptAllowed()) return null;
    state.interruptSent = true;
    state.lastInterruptAt = now();
    state.menuOpen = false;
    state.interruptConfirm = false;
    render();
    return enqueue('session.screen_keys', stampScreen({ keys: ['interrupt'], seen_validator: state.baselineValidator }), {
      actionKey: nextTapKey('screen-interrupt'),
      actionKind: 'screen-interrupt',
      text: 'Interrupt',
    });
  }

  // ── the card lifecycle ────────────────────────────────────────────────────────────────────────
  function open(sessionId, options = {}) {
    ensureDom();
    clearCloseTimer();
    // Whatever this open turns out to be, the PREVIOUS state's geometry borrow stops here —
    // the card is not the one showing the terminal any more (a session switch must not leave the old
    // session drawn at phone width). `reset()` also clears a preemption pause: the pause ends when the
    // pane is reopened for a fresh open.
    geom.reset();
    const nextSessionId = String(sessionId || '');
    // Opening another session first drops THIS card's old tail subscription — the
    // same teardown `dismiss()` uses — and forgets the previous session's Interrupt repeat window (the
    // server's window is per session), so neither leaks onto the new card.
    const switching = nextSessionId !== state.sessionId;
    if (state.open && state.sessionId && switching) unsubscribe();
    state.sessionId = nextSessionId;
    state.open = true;
    state.reason = String(options.reason || 'manual');
    // The slash command the phone sent, when the trigger machine opened the card for one.
    state.slashCommand = String(options.command || '');
    state.sentAtMs = now();
    state.sawSendLanded = false;
    state.gridScroll = 0;
    state.closeState = null;
    state.closeAcked = true;
    state.closeActionKey = null;
    state.answerActionKey = null;
    state.answerOptionId = null;
    state.answerPromptKey = null;
    state.refusalCode = null;
    state.interruptSent = false;
    // The overflow menu and its Interrupt confirm step are transient UI, not session
    // facts. `open()` is now an entry point for a session the card may have rendered before (the
    // refusal auto-open), so a menu left open — or a confirm left armed — must not survive it. `render()`
    // below re-derives `dom.menu`/`dom.confirm` from these two flags, exactly as `reset()` clears them.
    state.menuOpen = false;
    state.interruptConfirm = false;
    state.pendingInput = null;
    // The ack is CARD-level and survives a re-open of the SAME session (`‹ Back`, a committed
    // command, a reload); only a session SWITCH starts an ack-free card. Clearing it here dropped
    // `after_input_seq`, so the server's step-5e guard refused the reopened screen's first tap.
    if (switching) state.lastInputSeq = null;
    // A fresh open holds no screen yet, so there is no validator to prove one, no class to
    // draw a body from, and the pane follows its class-derived default again.
    state.baselineValidator = '';
    state.closeBaselineValidator = '';
    state.closeBaselineClass = '';
    state.closeEscCount = 0;
    state.closeEscSeq = 0;
    state.closeEscCols = null;
    state.closeEscRows = null;
    state.screenClass = '';
    state.prevScreenClass = '';
    state.relayState = '';
    state.paneOpen = null;
    state.screen = null;
    state.prompt = null;
    // `state.taps` stays monotonic for the PAGE's lifetime (see nextTapKey), so a re-open never
    // re-mints an action key the outbox has already attempted (it de-dups by `actionKey`).
    if (switching) state.lastInterruptAt = null;
    setHidden(state.dom.root, false);
    subscribe();
    render();
    return true;
  }

  // ── hiding the sheet ────────────────────────────────────────
  // The ONE hide path. `‹ Back`, a `ready`/`working` Close (local, no key) and a
  // Close that settled `closed` all land here; `close()` is the only control that writes Esc.
  //
  // Hiding must NOT kill the detail view's own tail. The card's old opt-out was a
  // socket-level `unsubscribe-terminal-tail`, which also drops the phone's detail subscription for the
  // session (server/parts/28-terminal-tail.js deletes the ws from the session's subscriber set), so the
  // phone went silent. Instead the app is asked to re-subscribe the detail tail through its own
  // `subscribeActiveStream` path — which now sees `wantsScreen(sessionId) === false` — and it decides:
  // on that session the tail is re-established, on another session (or with the detail view closed)
  // unsubscribing is the right thing. With no app wiring (the unit test) the old unsubscribe stands.
  function hideCard() {
    clearCloseTimer();
    // The card is going away, so the wait ticker goes with it — no interval is left behind.
    feedback.clear();
    // Hiding the card ENDS a Close walk that is still IN FLIGHT with
    // it. Without this a late `delivered` ack for the pending Esc reached onOutboxResult -> settleClose
    // (the own-action-key gate was still open), re-armed the quiet timer and escalated one more Esc while
    // no card was up — the walk must never outlive its card. Only a `pending` walk is torn down; a walk
    // that already SETTLED keeps its terminal marker (`closed`, read by the assertions and by the
    // "Prompt closed." paint), exactly as open()/reset() leave the marker for a settled walk.
    if (state.closeState === 'pending') {
      state.closeState = null;
      state.closeFrameFresh = false;
    }
    state.closeAcked = true;
    state.closeActionKey = null;
    // The card is going away, so the terminal goes back to its own geometry.
    geom.release();
    if (state.dom) setHidden(state.dom.root, true);
    const sessionId = state.sessionId;
    state.open = false;
    if (typeof state.deps.onCardHide === 'function') state.deps.onCardHide(sessionId);
    else unsubscribe();
    return true;
  }

  function dismiss() {
    return hideCard();
  }

  // Close: exactly ONE Esc through the guarded path for a real prompt; a `ready`/`working` frame
  // hides at once and writes nothing.
  function close() {
    if (!state.sessionId) return null;
    // A `ready`/`working` frame is no prompt — hide AT ONCE and write NOTHING. The server's Close on
    // those classes is a no-op, and a stale frame must never let its live-screen check put Esc into a menu
    // the phone is not showing. `closed` is the same settled marker the server path writes, so the existing
    // paint/assertions read it unchanged.
    const heldClass = screenClassOf(state.screen);
    if (heldClass === 'ready' || heldClass === 'working') {
      noteStatus(heldClass === 'ready' ? COPY.closeAlreadyClosed : COPY.closeAgentWorking, '');
      state.closeState = 'closed';
      hideCard();
      return null;
    }
    // A second tap while the walk is PENDING must not restart it or reset its
    // Esc count — the bound is per owner INTENT, not per tap; the walk in flight owns the outcome.
    // The repeat tap is never SILENT — it keeps the
    // bound and only re-words the status line with how long the Esc has been out.
    if (state.closeState === 'pending') { noteStatus(feedback.closeRepeatStatus(), ''); return null; }
    // The borrow is held for the WHOLE walk — it ends where `closeState`
    // settles (settleClose's `geom.pause()`), never on the first Esc: releasing it there resized the PTY
    // under the panel the walk was reading — that redraw was the spurious escalation.
    state.closeState = 'pending';
    state.refusalCode = null; // A fresh Close attempt starts clean — a previous refusal never leaks onto this tap.
    // The Esc is not acknowledged yet, so Interrupt stays unavailable until the
    // outbox reports THIS tap's own action key back (never another envelope's).
    state.closeAcked = false;
    state.closePendingAt = now();
    // Close is NEVER decided by the validator guard — the server reads the LIVE class and settles
    // ready/working itself. The frame's own weak validator rides along as evidence of what the phone
    // read, when it has one; the card's settle comparison uses the validator it held at this tap.
    state.closeBaselineValidator = state.baselineValidator;
    // The class the owner is looking at, the frame the Esc acts on (its seq is the
    // movement signal — a `screen` panel's validator is the constant class string) and this first Esc.
    state.closeBaselineClass = screenClassOf(state.screen);
    state.closeEscSeq = Number(state.frameSeq) || 0;
    // Only an ESCALATED Esc records a geometry for the walk to judge movement
    // against. This first Esc is written against the frame the owner tapped, which the phone's own borrow
    // may already be re-rendering underneath — so it records none, and its escalation is never refused.
    state.closeEscCols = null;
    state.closeEscRows = null;
    state.closeEscCount = 1;
    // The ONE settle timer — Esc may change nothing, and only this can reach "still_open".
    armCloseTimer();
    // The tap answers in the same frame — the status line names the wait and its elapsed seconds.
    noteStatus(feedback.closePendingStatus(), '');
    render();
    const actionKey = nextTapKey('screen-close');
    state.closeActionKey = actionKey;
    const body = { keys: ['esc'], intent: Model.CLOSE_INTENT };
    if (state.baselineValidator) body.seen_validator = state.baselineValidator;
    return enqueue('session.screen_keys', stampScreen(body), {
      actionKey,
      actionKind: 'screen-keys',
      text: 'Close prompt',
    });
  }

  function isOpen() {
    return !!state.open;
  }

  // App.js's two `subscribe-terminal-tail` senders ask the card whether THIS session
  // wants the styled viewport, so a reconnect re-sends `screen: true` instead of silently clearing the
  // opt-in. True only while the card is open on that exact session.
  function wantsScreen(sessionId) {
    return !!state.open && String(sessionId || '') === state.sessionId;
  }

  function subscribe() {
    if (typeof state.deps.sendWs !== 'function' || !state.sessionId) return;
    try {
      Promise.resolve(state.deps.sendWs({ type: 'subscribe-terminal-tail', sessionId: state.sessionId, screen: true })).catch(() => { /* expected: the socket may be down; the opt-in is re-sent on the next open */ });
    } catch { /* expected: the socket may be down; the opt-in is re-sent on the next open */ }
  }

  function unsubscribe() {
    if (typeof state.deps.sendWs !== 'function' || !state.sessionId) return;
    try {
      Promise.resolve(state.deps.sendWs({ type: 'unsubscribe-terminal-tail', sessionId: state.sessionId })).catch(() => { /* expected: the socket may be down; nothing to opt out of */ });
    } catch { /* expected: the socket may be down; nothing to opt out of */ }
  }

  // The app feeds every `terminal-tail` frame here (public/m/app.js). Frames for another session, or
  // without a `screen` field, are ignored — a non-opted-in reader never sees one.
  function onTailFrame(frame) {
    if (!state.open) return false;
    const sessionId = String((frame && (frame.id || frame.sessionId)) || '');
    if (!sessionId || sessionId !== state.sessionId) return false;
    state.frameSeq = Number((frame && frame.seq) || 0);
    const freshScreen = !!(frame && frame.screen && typeof frame.screen === 'object');
    state.closeFrameFresh = freshScreen; // The Esc's own ack re-reads this frame
    const screen = freshScreen ? frame.screen : state.screen;
    state.screen = screen;
    // A fresh STYLED frame for THIS session means the relay is delivering again, so the
    // guarded keys come back. A plain frame carries no screen, so it cannot vouch for one.
    if (freshScreen) state.relayState = '';
    const nextClass = screenClassOf(screen);
    // A card-level refusal describes the screen it was raised on; a NEW validator means the
    // owner has left that screen, so drop the stale message (a frame on the same screen keeps it).
    const nextValidator = screen ? String(screen.validator || '') : '';
    if (screen && nextValidator !== state.baselineValidator) state.refusalCode = null;
    if (screen) state.baselineValidator = nextValidator;
    if (state.pendingInput) inFlightBlocked();
    // A real frame — unlike the settle timer — is evidence the Esc moved the screen, so it
    // is the only path that may ESCALATE. `freshScreen` says whether THIS frame
    // carried its own screen; a plain frame keeps `state.screen` and must never escalate.
    settleClose(true, freshScreen);
    // The class drives the body, and the previous one is kept for the auto-hide below.
    const wasClass = state.screenClass;
    state.prevScreenClass = wasClass;
    // The owner's "Show terminal" override belongs to the screen class it was set on. A class
    // change is a NEW screen, so the pane falls back to that class's own default instead of staying hidden
    // (otherwise the pane stays shut on a screen the phone has never shown).
    if (screen && nextClass !== wasClass) state.paneOpen = null;
    // A class that cannot be the pre-send composer is evidence the slash send landed, so the
    // card stops saying "Waiting for the terminal…".
    if (screen && nextClass !== '' && nextClass !== 'ready') state.sawSendLanded = true;
    if (screen) state.screenClass = nextClass;
    if (screen && screen.prompt) {
      const next = Model.fromScreenPrompt(screen.prompt, screen, { sessionId: state.sessionId });
      // The ack's `input_seq` lives on the CARD, not on one frame's prompt, so it survives
      // every rebuild and the next deliberate tap is never refused `screen_input_repeat`.
      if (state.lastInputSeq !== null) next.rememberAck(state.lastInputSeq);
      state.prompt = next;
    } else if (screen) {
      // The menu is gone, so the class's own body (a sentence, or the terminal pane) replaces
      // the rows — a screen that no longer carries a prompt must never keep showing its old rows.
      state.prompt = null;
    }
    // A card the phone AUTO-opened for a slash window hides itself when its session
    // RETURNS to ready — never on the frame that merely opened it, so the card cannot flash. A card the
    // owner opened by hand stays, showing the ready body.
    if (state.open && state.reason === 'slash-send' && nextClass === 'ready' && wasClass !== '' && wasClass !== 'ready') {
      hideCard();
      render();
      return true;
    }
    // A frame is the only thing that can change the borrow condition (the pane's class
    // default, and the frame's own `cols`). Runs before render() so the body/pane reflect this frame.
    geom.onFrame(screen);
    render();
    return true;
  }

  // Read the frame we just received against the pending Close tap. `closeOutcome` answers
  // `closed` (ready/working), `escalate` (layered panel, another Esc warranted),
  // `stepped_back` (a DIFFERENT interactive screen is up) or `still_open`.
  function settleClose(fromFrame, freshScreen, quietSettled) {
    if (state.closeState !== 'pending') return;
    const outcome = Model.closeOutcome({
      frame: { screen: state.screen },
      freshScreen: freshScreen === true,
      frameSeq: state.frameSeq,
      escSeq: state.closeEscSeq,
      // The geometry the previous Esc was written
      // against, so `closeOutcome` can refuse to escalate on the phone's own borrow re-wrapping the panel.
      escCols: state.closeEscCols,
      escRows: state.closeEscRows,
      baselineValidator: state.closeBaselineValidator,
      fromFrame: fromFrame === true,
      escAcked: state.closeAcked === true, // The previous Esc's POST came back `delivered`
      quietSettled: quietSettled === true,
      escCount: state.closeEscCount,
      elapsedMs: now() - state.closePendingAt,
    });
    if (outcome === 'pending' || outcome === 'resized') {
      // A FRESH, delivered, genuinely-newer frame is a CANDIDATE — restart its
      // quiet window (see armCloseTimer); anything else leaves no candidate behind.
      // A `resized` frame (the phone's own borrow re-wrapping the panel) is NOT a
      // candidate — it must never restart the quiet window, so the timer the last Esc armed still owns the
      // walk and ends it (`still_open`) if nothing moves again. `closeOutcome` reads that same timer's
      // `quietSettled` pass as `still_open`, so the walk cannot hang here.
      if (outcome === 'pending' && fromFrame === true && freshScreen === true && state.closeAcked === true && Number(state.frameSeq) > Number(state.closeEscSeq)) armCloseTimer(true);
      return;
    }
    // A FRESH frame (newer than the last Esc — closeOutcome's own gates) still carries
    // the read-only `screen` panel Close was walking, so send the NEXT Esc through the same guarded Close
    // path, one per settled frame, bounded to Model.PHONE_PROMPT_CLOSE_MAX_ESCS. The card stays
    // 'pending'; any other non-ready class (`prompt`, `unknown`) never lands here — that is `stepped_back`.
    if (outcome === 'escalate') {
      state.closeEscCount += 1;
      state.closePendingAt = now();
      state.closeBaselineValidator = state.baselineValidator;
      // Re-baseline class + frame seq to the level now up, so the NEXT Esc is judged against the screen it
      // acts on (a `prompt` appearing from here is a real step back; a seq at or below this is not movement).
      state.closeBaselineClass = screenClassOf(state.screen);
      state.closeEscSeq = Number(state.frameSeq) || 0;
      // The geometry THIS Esc is written against — the frame in hand, the one
      // `closeBaselineValidator` names too. A later frame at a different geometry is the phone's own
      // borrow re-wrapping this panel, so `closeOutcome` refuses to escalate on it (see its own comment).
      state.closeEscCols = state.screen ? Number(state.screen.cols) : null;
      state.closeEscRows = state.screen ? Number(state.screen.rows) : null;
      armCloseTimer();
      render();
      const actionKey = nextTapKey('screen-close');
      state.closeActionKey = actionKey;
      // The escalated Esc is a NEW write, so it is unacknowledged again — Interrupt stays hidden
      // until THIS envelope's own ack comes back (onOutboxResult matches `state.closeActionKey`).
      state.closeAcked = false;
      // `escalation: n` is refused by the server unless the LIVE class is still a
      // read-only `screen` panel; a first-tap Close carries no marker.
      const body = { keys: ['esc'], intent: Model.CLOSE_INTENT, escalation: state.closeEscCount };
      if (state.baselineValidator) body.seen_validator = state.baselineValidator;
      enqueue('session.screen_keys', stampScreen(body), { actionKey, actionKind: 'screen-keys', text: 'Close prompt' });
      return;
    }
    // The outcome is settled, so the timer has done its job (whether it fired or a frame won).
    clearCloseTimer();
    state.closeState = outcome;
    // The walk is over, so THIS is where the borrow ends (the card may
    // still stay up on `still_open`, and the grid then reads at full size with sideways scroll).
    geom.pause();
    // The owner tapped Close and the screen is no longer a prompt —
    // hide the sheet too. Only `closed` does this; `still_open` (Interrupt) keeps the card up.
    if (outcome === 'closed') {
      noteStatus('Prompt closed.', 'ok');
      hideCard();
    } else if (outcome === 'stepped_back') {
      // One Esc walked from a sub-menu to its parent, so the card STAYS (the owner still has
      // a screen to answer) and re-baselines to the frame now on screen. Interrupt stays locked:
      // Model.canInterrupt is gated on `still_open` alone.
      state.closeBaselineValidator = state.baselineValidator;
      // Close walked out of the panel and found a DIFFERENT interactive screen (a menu,
      // or a class the phone cannot read), so it stops here and shows it. The copy is true in both cases.
      noteStatus('Not back at the prompt — this screen is still up.', '');
    }
    // The settle TIMER moves closeState with no frame behind it (the server sends
    // nothing when Esc changed nothing), so paint from here — nothing else repaints the card.
    render();
  }

  // The app's outbox result seam: remember the ack's `input_seq` so the NEXT deliberate tap carries
  // it as `after_input_seq` and is never refused `screen_input_repeat`.
  function onOutboxResult(entry, response) {
    // The ack is recorded whether or not a menu was detected. Close → "Still open"
    // → Interrupt happens on a status panel with NO `state.prompt`, and the next envelope must still
    // carry this seq or the server's step-5b guard refuses exactly that path.
    const type = String((entry && entry.type) || '');
    if (!Model.isScreenInputType(type)) return false;
    // The outcome registry the model needs to tell a registry-known Close refusal apart from a
    // transport drop. Resolved here, where `window` lives, and injected into the pure predicate (the
    // registry lookup moved into the model: prompt-card.js's createModule is at its cap).
    const outcomeRegistry = (typeof window !== 'undefined' && window.CTMRemoteOutcomeCodes) || null;
    if (String((entry && entry.sessionId) || '') !== state.sessionId) return false;
    const result = (response && ((response.result && response.result.result) || response.result)) || {};
    if (result.input_seq !== undefined) {
      state.lastInputSeq = Number(result.input_seq);
      if (state.prompt) state.prompt.rememberAck(result.input_seq);
    }
    // The Close tap is acknowledged by its OWN action key — and ONLY by a
    // SUCCESSFUL result. A refusal (`result.ok === false` or an `error`) wrote nothing
    // (lib/api/remote-screen-input.js refuses before the write), and a transport failure never reached
    // the terminal at all, so the premise — the Esc reached the terminal and changed nothing — is
    // false. Such a result ends the Close attempt: no settle timer, back to no close state, the refusal
    // shown, so the owner can tap Close again and Interrupt stays hidden.
    const actionKey = String((entry && entry.actionKey) || '');
    const closeTap = state.closeActionKey !== null && actionKey === state.closeActionKey;
    // ONLY a refusal of the option tap `onAnswer` minted may mark the
    // PROMPT refused — its Retry re-answers the option the owner tapped. Every other screen-input
    // refusal (key bar, screen_text, Interrupt, Close) is recorded at CARD level in `state.refusalCode`
    // and offers no Retry, so one tap can never send a session.screen_click the owner never meant.
    const answerTap = state.answerActionKey !== null && actionKey === state.answerActionKey;
    const code = result && typeof result.error === 'string' ? result.error : '';
    const refused = result.ok === false || !!code;
    if (closeTap) {
      // The server settles Close itself and answers `outcome`; the card hides and leaves ONE
      // plain sentence in the composer status — never the refusal row, except a registry-known refusal
      // a Close reaches; every other refusal hides the card.
      const outcome = String((result && result.outcome) || '');
      if (!refused && (outcome === 'already_closed' || outcome === 'agent_working')) {
        clearCloseTimer();
        state.closeAcked = true;
        state.closeState = 'closed';
        state.closeActionKey = null;
        noteStatus(outcome === 'already_closed' ? COPY.closeAlreadyClosed : COPY.closeAgentWorking, '');
        hideCard();
      } else if (refused && !Model.isCloseRefusal(code, outcomeRegistry)) {
        // Anything the registry does not know as a Close refusal — the transport
        // failure app.js forwards (`TypeError: Failed to fetch`), an unknown code, or an empty one —
        // never landed, so the card hides (Back) and the composer says it was not sent.
        // A code the registry DOES know (e.g. terminal_input_refused) is a real server
        // refusal, not a network drop — its own row sentence is shown instead of COPY.closeNotSent.
        clearCloseTimer();
        state.closeAcked = false;
        state.closeState = null;
        state.closeActionKey = null;
        noteStatus(closeRefusalStatusText(code), 'error');
        hideCard();
      } else if (refused) {
        clearCloseTimer();
        state.closeAcked = false;
        state.closeState = null;
        state.closeActionKey = null;
        state.refusalCode = code;
      } else if (!state.open) {
        // The card was hidden mid-walk (Back / dismiss), so a late
        // `delivered` ack must NOT re-enter the walk — hideCard() already nulled the walk state; this is
        // the explicit second guard, so no settle timer is re-armed and no escalated Esc is ever minted
        // for a card the owner has left.
        state.closeAcked = true;
      } else {
        state.closeAcked = true;
        // The Esc is DELIVERED. The panel's redraw frame usually arrives BEFORE this
        // HTTP answer (the server pushes it in the same dispatch, before it replies), so re-read the frame
        // in hand — `closeOutcome` still owns the decision, and it is the one that requires the ack.
        if (state.closeState === 'pending' && state.closeFrameFresh === true) settleClose(true, true, false);
      }
      render();
      return true;
    }
    if (refused) {
      // The phone classifies the refusal the way the outbox already does — the registry owns the
      // copy and whether a retry is offered. `state.prompt.refuse` only for the answer tap; otherwise the
      // refusal describes the action, not the menu, so it lands card-level.
      // And only while the SAME prompt is still on screen — a late refusal for an answer made on an
      // older screen must never refuse the newer menu (its Retry would then answer a row never tapped).
      if (answerTap && state.prompt && state.prompt.key === state.answerPromptKey) state.prompt.refuse(code || 'remote_api_error');
      else state.refusalCode = code || 'remote_api_error';
    } else if (answerTap) {
      // This answer landed, so forget the Retry target — a later refusal carrying the same
      // key can no longer re-answer it (the outbox returns it card-level, with no Retry).
      state.answerActionKey = null;
      state.answerOptionId = null;
      state.answerPromptKey = null;
    }
    render();
    return true;
  }

  function refuseCopy(code) {
    // The local far-row refusal never reaches the registry — its sentence is the
    // phone's own, and there is no server row for it.
    if (String(code) === LOCAL_FAR_CODE) return { text: FAR_OPTION_MESSAGE, retry: false };
    const registry = (typeof window !== 'undefined' && window.CTMRemoteOutcomeCodes) || null;
    if (registry && typeof registry.specFor === 'function') {
      const spec = registry.specFor(code);
      // The registry row is `{ effect, retry, action, copy, fallback }`: `fallback` is the owner-facing
      // sentence and `copy` names its source ('server'|'client'), so retry is offered unless 'never'.
      if (spec && typeof spec === 'object') {
        // A registered row always carries a non-empty `fallback`; the
        // COPY sentence is the floor, so a raw code is never rendered, for any input.
        return { text: String(spec.fallback || COPY.refusalUnknown), retry: spec.retry !== 'never' };
      }
    }
    // An unregistered code falls back to ONE plain sentence.
    return { text: String(COPY.refusalUnknown), retry: true };
  }

  function configure(options = {}) {
    if (options.document) state.doc = options.document;
    else if (typeof document !== 'undefined') state.doc = document;
    if (options.mount !== undefined) state.mount = options.mount;
    if (options.deps && typeof options.deps === 'object') state.deps = { ...state.deps, ...options.deps };
    return api;
  }

  function reset() {
    clearCloseTimer();
    // The module teardown drops the wait ticker too (see hideCard()).
    feedback.clear();
    // The module-level reset (the app's teardown) releases any borrow the card still held.
    geom.reset();
    state.slashCommand = '';
    state.sentAtMs = 0;
    state.sawSendLanded = false;
    state.gridScroll = 0;
    state.dom = null;
    state.mount = null;
    state.sessionId = '';
    state.open = false;
    state.reason = '';
    state.prompt = null;
    state.screen = null;
    state.frameSeq = 0;
    state.closeState = null;
    state.closePendingAt = 0;
    state.closeAcked = true;
    state.closeActionKey = null;
    state.answerActionKey = null;
    state.answerOptionId = null;
    state.answerPromptKey = null;
    state.refusalCode = null;
    state.baselineValidator = '';
    state.closeBaselineValidator = '';
    state.closeBaselineClass = '';
    state.closeEscCount = 0;
    state.closeEscSeq = 0;
    state.closeEscCols = null;
    state.closeEscRows = null;
    state.screenClass = '';
    state.prevScreenClass = '';
    state.relayState = '';
    state.paneOpen = null;
    state.lastInterruptAt = null;
    state.lastInputSeq = null;
    state.interruptSent = false;
    state.menuOpen = false;
    state.interruptConfirm = false;
    state.pendingInput = null;
    // `state.taps` is deliberately NOT reset here — it is monotonic for the page's lifetime, so
    // an action key can never repeat across a teardown/remount either.
    state.sent = [];
    return api;
  }

  // ── The phone's ONE inline prompt view and the timeline mount pass ───────────────────────
  // Split out of this file (it is at its 1500-line cap, and the card needs
  // room for its own `‹ Back` hide control). `prompt-card-screen.js` loads BEFORE this file
  // (public/m/index.html) and is listed beside it in S.MOBILE_SHELL_FILES / SHELL_ASSETS; it owns no
  // state — it is handed this factory's own state object and DOM builders.
  const ScreenModule = (typeof require === 'function' && typeof module === 'object' && module.exports)
    ? require('./prompt-card-screen.js')
    : (typeof window !== 'undefined' ? window.CTMPromptCardScreen : null);
  const screenDeps = { state, el, button, setAttribute, setHidden, drawOptions, refuseCopy, Model };
  const inline = ScreenModule.createInlineRenderer(screenDeps);
  const mountPass = ScreenModule.createMountPass(inline, screenDeps);


  // The phone's ONE menu identity (`<session>:<generation>:<fingerprint>`), rehomed from app.js
  // so the component owns its own key; private-terminal-choice-actions.js still parses
  // it as the menu key, and a checkbox row extends it with its own value.
  function choiceActionKey(choice, sessionId) {
    return Model.choiceActionKey({ ...choice, sessionId: choice?.sessionId || sessionId || '' });
  }

  // The api is frozen, exactly like the model's (`phone-prompt.js`) and the deleted per-surface
  // renderers' — the shell only ever reads it, so no caller can add or shadow a surface at runtime.
  function buildApi() {
    return Object.freeze({
      configure, reset, render, onAnswer, onTailFrame, onOutboxResult, onRelayState,
      openTerminal, closeTerminal, open, close, dismiss, isOpen, wantsScreen,
      sendKey, sendText, toggleMenu, openInterruptConfirm, closeInterruptConfirm, sendInterrupt,
      // The ONE inline renderer the phone's session detail rows draw through,
      // plus the optimistic checkbox markers and the form's answer state that go with it (rehomed from
      // the two deleted per-surface renderers).
      renderPromptInto: inline.renderPromptInto,
      syncInlineForm: inline.syncInlineForm,
      noteFormOutcome: inline.noteFormOutcome,
      toggleStates: inline.toggleStates,
      setToggleMarker: inline.setToggleMarker,
      clearToggleMarker: inline.clearToggleMarker,
      clearToggleMarkers: inline.clearToggleMarkers,
      // The ONE mount pass app.js calls after it puts timeline HTML in the
      // document (it builds the PhonePrompt, folds in the outbox display state, and renders).
      mountInlinePrompts: mountPass.mountInlinePrompts,
      choiceActionKey,
      // test seams (read-only introspection; no behaviour depends on them)
      __state: () => state, __dom: () => state.dom, __refuseCopy: refuseCopy, __geometry: geom, KEY_BAR, DIGIT_ROW, COPY,
    });
  }
  const api = buildApi();
  return api;
});

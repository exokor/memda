//@provides: CTMRemoteOutcomeCodes
//
// ONE registry that maps
// every refusal code the remote-message pipeline can return to `{ effect, retry, action, copy,
// fallback }`. The server stamps each answer with the outcome vocabulary (lib/remote-outcome-stamp.js
// #stampRemoteOutcome) and the phone classifies with the SAME rows (public/m/send-outcome.js), so a code
// is classified the same way on both sides — including for a box on older code that relays an unstamped
// answer (lib/phone-owner-route.js #_forward).
//
// Dual-mode, exactly like its siblings (public/js/core/provider-user-context-patterns.js): one source
// file, `module.exports` for Node/the server/the node tests, and a browser global for the phone shell
// (`public/m/index.html` loads it before the phone scripts; `public/m/sw.js` carries it in SHELL_ASSETS).
//
// NO WILDCARD ROWS. Every literal code is a row; the two FAMILIES — the `owner_*` prefix and the
// `*_lookup_failed` suffix — are matched by `specFor` through the explicit OWNER_PREFIX_SPEC /
// LOOKUP_SUFFIX_SPEC tables below (documented there), never by a wildcard key here.
//
// `copy` names where the owner-facing sentence comes from: 'client' = the phone's own
// `remoteSendErrorMessage` / `approvalOutcomeMessage` wording; 'server' = the handler's own `message`
// field. `fallback` is the plain-English sentence the phone shows when neither is available, and
// it is REQUIRED and non-empty on every row (meta-test, fails an empty one). A raw code is
// never shown on its own.

// `row` is the ONE frozen-row factory, and it lives at module scope (like public/js/core/service-groups.js's
// tables) so the registry closure below can stay at its own-line budget (docs/contributing/function-size.md):
// the closure is at that budget, and a row placed inside it would not fit.
const CTM_REMOTE_ROW = (effect, retry, action, copy, fallback) => Object.freeze({ effect, retry, action, copy, fallback });

// The terminal-size-borrow refusals.
// The phone asked to borrow the terminal's columns while its prompt card shows the pane. Nothing was typed
// in any refusal below (effect 'none'): the request was malformed, the session is not live, another phone
// holds the borrow, or the desktop just used the terminal and the phone has to borrow again from a fresh
// read. The borrow itself never writes terminal content. The closure below spreads this table
// into `CODES`, so `specFor` and the phone still read ONE registry.
const CTM_REMOTE_GEOMETRY_BORROW_CODES = Object.freeze({
  geometry_invalid: CTM_REMOTE_ROW('none', 'never', 'none', 'server', 'That terminal size request is not one CTM can make. Open the terminal pane again.'),
  geometry_borrow_preempted: CTM_REMOTE_ROW('none', 'user', 'open_session', 'server', 'The terminal was just used on the computer, so CTM gave it its own size back. Open the pane to borrow it again.'),
  geometry_borrow_not_holder: CTM_REMOTE_ROW('none', 'user', 'open_session', 'server', 'Another phone is holding this terminal size. Open the pane on this phone to take it over.'),
  geometry_unavailable: CTM_REMOTE_ROW('none', 'auto', 'wait', 'server', 'CTM could not change the terminal size yet. Retrying.'),
});

(function () {
  'use strict';

  // One row per code: a frozen { effect, retry, action, copy, fallback } record (the module-scope factory).
  const row = CTM_REMOTE_ROW;

  /** @typedef {'none'|'partial'|'full'|'unknown'} InputEffect */
  /** @typedef {'auto'|'user'|'never'} RetryPolicy */
  /** @typedef {'resend'|'wait'|'open_session'|'pair'|'activate'|'none'} OutcomeAction */
  /** @typedef {{ effect: InputEffect, retry: RetryPolicy, action: OutcomeAction, copy: 'server'|'client', fallback: string }} CodeSpec */

  // One row per code. `effect` is the registry DEFAULT; a handler return site whose effect differs
  // from this default sets `input_effect` explicitly, and the stamp honours that
  // override. Keep the rows sorted by code for review.
  /** @type {Readonly<Record<string, CodeSpec>>} */
  const CODES = Object.freeze({ ...CTM_REMOTE_GEOMETRY_BORROW_CODES,
    // --- busy / transient ownership refusals (nothing typed; auto re-queue) -------------------
    command_deferred_until_idle: row('none', 'auto', 'wait', 'client', 'The agent is mid-turn. CTM will send this when it goes idle.'),
    lead_model_switching: row('none', 'auto', 'wait', 'client', 'This session is switching its lead model. CTM will send this once the switch settles.'),
    provider_unavailable: row('none', 'user', 'open_session', 'server', 'CTM could not reach the agent provider for this session. Try again in a moment.'),
    session_busy: row('none', 'auto', 'wait', 'client', 'The agent is busy. CTM will send this when it is free.'),
    session_input_in_flight: row('none', 'auto', 'wait', 'client', 'Another prompt is already being delivered to this session. CTM will send this next.'),
    session_resume_not_ready: row('none', 'auto', 'wait', 'client', 'This session is still restoring. CTM will send this once it is ready.'),
    provider_not_ready: row('none', 'auto', 'wait', 'client', 'The agent is still starting. CTM will send this when its prompt is ready.'),
    memda_busy: row('none', 'auto', 'wait', 'client', 'Memda is busy. CTM will send this when it is free.'),

    // --- waiting on the user (open the session) ----------------------------------------------------
    session_waiting_for_approval: row('none', 'user', 'open_session', 'client', 'This session is waiting for an approval or choice. Answer that prompt, then send again.'),
    session_waiting_on_notice: row('none', 'user', 'open_session', 'client', 'This session is showing a notice. Open it, then send again.'),

    // --- gone / unusable session -------------------------------------------------------------------
    session_not_found: row('none', 'never', 'open_session', 'server', 'This session no longer exists on that computer.'),
    message_required: row('none', 'never', 'open_session', 'server', 'Type a message before sending.'),
    session_not_live: row('none', 'user', 'activate', 'client', 'This session is not accepting terminal input. Activate it to send.'),
    not_memda_session: row('none', 'never', 'open_session', 'server', 'This is not a Memda session, so CTM did not send the reply there.'),

    // --- the text reached the PTY but Enter did not (partial) --------------------------------------
    enter_refused_after_text: row('partial', 'never', 'open_session', 'server', "Typed into the terminal but Enter was refused. The text is in the terminal's input."),
    terminal_input_refused: row('partial', 'never', 'open_session', 'server', "Typed into the terminal but the write was refused. The text may be in the terminal's input."),

    // --- choice / question-flow refusals (nothing typed) -------------------------------------------
    invalid_choice: row('none', 'never', 'none', 'server', 'That is not a choice CTM can make on this screen.'),
    invalid_choice_nav: row('none', 'never', 'none', 'server', 'Navigation must be prev or next.'),
    invalid_choice_text: row('none', 'never', 'none', 'server', 'That answer text is not valid for this choice.'),
    choice_prompt_not_found: row('none', 'never', 'none', 'server', 'CTM could not find an active choice menu in this terminal.'),
    choice_stale: row('none', 'never', 'none', 'server', 'This choice menu changed since the card was drawn. Refresh and try again.'),
    choice_not_question_flow: row('none', 'never', 'none', 'server', 'This is not a question flow CTM can advance.'),
    choice_not_submit_form: row('none', 'never', 'none', 'server', 'The active choice menu does not have a separate submit step.'),
    choice_form_no_checked_option: row('none', 'never', 'none', 'server', 'Choose an option before submitting this form.'),
    choice_option_not_found: row('none', 'never', 'none', 'server', 'CTM could not find that option in the current menu.'),
    choice_read_unavailable: row('none', 'user', 'resend', 'server', 'CTM could not read this terminal. Try again in a moment.'),
    choice_verify_failed: row('partial', 'never', 'none', 'client', 'CTM moved the highlight but did not select anything. The card shows where it is now.'),
    choice_freetext_already_checked: row('partial', 'never', 'none', 'client', 'That answer is already checked. Un-check it before typing a replacement.'),
    question_not_pending: row('none', 'never', 'none', 'server', 'This question is no longer waiting for an answer.'),
    answers_invalid: row('none', 'never', 'none', 'server', 'The answers did not match this question form.'),
    answers_unknown_question: row('none', 'never', 'none', 'server', 'One of the answers names a question this form does not have.'),
    answers_incomplete: row('none', 'never', 'none', 'server', 'Answer every question before submitting.'),

    // --- resume-prompt refusals --------------------------------------------------------------------
    stale_resume_generation: row('none', 'never', 'none', 'server', 'This resume prompt belongs to an older launch. Refresh and try again.'),
    resume_prompt_not_active: row('none', 'never', 'none', 'server', 'This resume prompt is no longer active.'),
    stale_prompt: row('none', 'never', 'none', 'server', 'This prompt changed since the card was drawn. Refresh and try again.'),

    // --- approval refusals -------------------------------------------------------------------------
    invalid_approval_decision: row('none', 'never', 'none', 'client', 'Use approve or deny.'),
    // The two codes lib/runtime-approval-resolve-contract.js emits for an approval the
    // phone cannot land. `invalid_approval_request` never reached the terminal (effect none); the decision
    // was sent for `approval_unverified` but the Mac could not confirm it, so the effect is unknown and the
    // phone's one action is a SAME-id check ("Check now"), never a new id.
    invalid_approval_request: row('none', 'never', 'none', 'client', "This request can't be answered from the phone. Open the session to answer it."),
    approval_unverified: row('unknown', 'never', 'wait', 'client', "CTM couldn't confirm the answer landed. Check the session."),
    approval_id_required: row('none', 'never', 'none', 'client', 'Refresh the approval card before responding.'),
    approval_superseded: row('none', 'never', 'none', 'client', 'A newer approval replaced this one. Open the session to answer the current card.'),
    approval_gone: row('none', 'never', 'none', 'client', 'This approval is gone. Open the session to see its current state.'),
    approval_decision_conflict: row('none', 'never', 'none', 'client', 'This approval was already answered the other way.'),
    approval_unknown: row('none', 'never', 'none', 'client', 'CTM could not find this approval. Open the session to see its current state.'),
    approval_not_pending: row('none', 'never', 'none', 'client', 'This approval is no longer pending.'),
    approval_id_not_actionable: row('none', 'never', 'none', 'client', 'This approval is still pending on the terminal and cannot be answered from here.'),
    approval_prompt_not_found: row('none', 'never', 'none', 'client', 'CTM could not find the approval prompt on screen.'),
    approval_prompt_unverified: row('unknown', 'never', 'open_session', 'client', "Decision sent but CTM couldn't confirm the prompt is the one it expects. Open the session."),
    approval_transition_unverified: row('unknown', 'never', 'open_session', 'server', "Decision sent but CTM couldn't confirm the dialog closed. Open the session to see it."),
    approval_persistence_unverified: row('unknown', 'never', 'open_session', 'client', "Decision sent but CTM couldn't record it durably. Open the session to check."),

    // --- idempotency-store refusals ----------------------------------------------------------------
    remote_command_conflict: row('none', 'never', 'open_session', 'server', 'This id was already used for a different command.'),
    remote_command_unresolved: row('unknown', 'auto', 'wait', 'server', 'CTM is still confirming this command. It will keep checking.'),

    // --- machine forward (same id retry) ------------------------------------------------------
    machine_unreachable: row('none', 'auto', 'wait', 'server', 'That computer is unreachable. CTM will retry the same command.'),
    machine_restarting: row('none', 'auto', 'wait', 'server', 'That computer is restarting. CTM will retry the same command.'),

    // --- auth / pairing / scope --------------------------------------------------------------------
    unauthorized: row('none', 'user', 'pair', 'client', 'This phone is not signed in for that computer. Pair it again.'),
    device_token_required: row('none', 'user', 'pair', 'client', 'This phone needs to pair with the computer before sending.'),
    device_mismatch: row('none', 'user', 'pair', 'client', 'This command came from a device the computer does not recognize. Pair again.'),
    insufficient_scope: row('none', 'user', 'pair', 'client', 'This phone does not have permission for that action. Pair again to grant it.'),
    remote_action_not_enabled: row('none', 'user', 'pair', 'client', 'Remote actions are turned off for this computer. Turn them on to send.'),
    peer_action_not_routable: row('none', 'user', 'pair', 'client', 'That computer is not set up to accept this action from the hub.'),
    // temporary-auth row: these two are an auth LOOKUP that could not run (503), not a refusal,
    // so they retry the same command — an explicit row wins over the owner_* "pair again" family
    // (command-outcome-policy.js temporaryAuthAvailability treats them the same way).
    owner_auth_unavailable: row('none', 'auto', 'wait', 'server', 'CTM could not check the owner sign-in right now. It will retry the same command.'),
    owner_session_unavailable: row('none', 'auto', 'wait', 'server', 'CTM could not check the owner session right now. It will retry the same command.'),
    remote_command_auth_unavailable: row('none', 'auto', 'wait', 'server', 'CTM could not check this command right now. It will retry the same command.'),

    // --- protocol / format refusals (a phone/box version disagreement) ------------------------------
    unknown_message_type: row('none', 'user', 'resend', 'server', 'This phone and CTM disagree on the message format. Reload the phone page.'),
    unsupported_message_version: row('none', 'user', 'resend', 'server', 'This phone and CTM disagree on the message version. Reload the phone page.'),
    message_replay_window_expired: row('none', 'user', 'resend', 'server', 'This message is too old to replay. Send it again.'),
    invalid_message_id: row('none', 'user', 'resend', 'server', 'That message id is not valid. Reload the phone page and send again.'),
    invalid_remote_child_id: row('none', 'user', 'resend', 'server', 'That carried-input id is not valid. Reload the phone page and send again.'),
    invalid_remote_command: row('none', 'user', 'resend', 'server', 'CTM could not read this command. Reload the phone page and send again.'),
    invalid_prompt_history_direction: row('none', 'user', 'resend', 'server', 'Prompt history direction must be previous or next.'),
    handler_missing: row('none', 'user', 'resend', 'server', "This build has no handler for that action. Update CTM on the session's computer."),
    trusted_target_unavailable: row('none', 'user', 'pair', 'server', 'CTM could not bind this command to a trusted computer. Pair again.'),
    trusted_target_mismatch: row('none', 'user', 'pair', 'server', 'This command does not match the computer it is bound to. Pair again.'),
    hosted_pairing_unavailable: row('none', 'user', 'pair', 'server', 'Hosted relay pairing is not connected yet.'),
    memda_unavailable: row('none', 'auto', 'wait', 'server', 'Memda is not reachable right now. CTM will retry.'),
    remote_api_error: row('unknown', 'user', 'open_session', 'server', 'CTM hit an unexpected error. Open the session to see its current state.'),
    root_permit_invalid: row('none', 'never', 'open_session', 'server', 'CTM refused this submission for a root prompt. Open the session to see its current state.'),
    handler_failed: row('unknown', 'never', 'open_session', 'server', 'The handler failed. Open the session to see its current state.'),
    composer_empty: row('none', 'user', 'none', 'server', 'There is nothing typed in the terminal to submit.'),

    // --- screen input ----------
    // The phone answered a terminal screen with keys or text. Nothing was typed in any refusal below
    // (effect 'none'): the screen moved, a turn is working, no frame was seen yet, or CTM
    // could not read it. `invalid_screen_key`/`invalid_screen_text` are closed-vocabulary contract
    // errors (lib/screen-keys.js), the phone's own bug, never a session state.
    screen_changed: row('none', 'user', 'none', 'server', 'The screen changed before your key arrived. Look again and retry.'),
    agent_working: row('none', 'user', 'none', 'server', 'The agent is working, so nothing was sent.'),
    screen_unseen: row('none', 'user', 'none', 'server', "The phone hasn't read this screen yet. Wait a moment and try again."),
    // The SAME frame as the last accepted input, whose ack (`after_input_seq`) the phone has not seen.
    screen_input_repeat: row('none', 'user', 'none', 'server', 'Your last tap is still being answered. Wait for the screen to update, then tap again.'),
    screen_unavailable: row('none', 'auto', 'none', 'server', 'CTM could not read the screen yet. Retrying.'),
    invalid_screen_key: row('none', 'never', 'none', 'server', 'That key is not one CTM can send to a terminal.'),
    invalid_screen_text: row('none', 'never', 'none', 'server', 'That text is not valid for this screen.'),
    // The click envelope and the interrupt key. A tap on a cell is only sent
    // when the mirror reports SGR mouse tracking; otherwise the terminal cannot receive a click at all
    // (`mouse_unavailable`, the phone falls back to the key bar). A tap outside the viewport CTM read is
    // the phone's own bug (`invalid_screen_click`, never retried). A second interrupt inside
    // PHONE_PROMPT_INTERRUPT_REPEAT_MS is refused outright (`interrupt_repeat_refused`, never retried) —
    // a repeated Ctrl-C can quit the CLI.
    mouse_unavailable: row('none', 'auto', 'none', 'server', 'This terminal is not reporting mouse input. Use the key bar.'),
    invalid_screen_click: row('none', 'never', 'none', 'server', 'That tap is not on the screen CTM can see. Look again and retry.'),
    interrupt_repeat_refused: row('none', 'never', 'none', 'server', 'A second interrupt was refused — a repeated Ctrl-C can quit the CLI.'),

    // --- minted by settling from evidence ----------------------------------------------------------
    not_dispatched: row('none', 'user', 'none', 'server', 'Nothing was typed. Send it again.'),
    typed_not_sent: row('partial', 'never', 'open_session', 'server', 'Typed into the terminal but not sent. Open the session to press Enter.'),
    restart_mid_command: row('unknown', 'never', 'open_session', 'server', 'CTM restarted while running this command. Open the session to see its current state.'),
    confirm_unreachable: row('unknown', 'auto', 'wait', 'server', "Couldn't reach the computer to confirm. CTM will check again when the connection is back."),
    principal_changed: row('none', 'user', 'none', 'server', 'You signed in as someone else since this was sent. Send it again from this sign-in.'),
  });

  // The TWO families named below are never literal wildcard rows: a code is matched
  // PREFIX-first (owner_*) then SUFFIX (…_lookup_failed). Documented here so the family behaviour is
  // reviewable at one place; the meta-test treats a match here as "produced/known".
  const OWNER_PREFIX_SPEC = row('none', 'user', 'pair', 'client', 'This phone is not authorized for the owner action on that computer. Pair again.');
  const LOOKUP_SUFFIX_SPEC = row('none', 'auto', 'wait', 'server', 'CTM could not look up this credential right now. It will retry the same command.');
  const OWNER_PREFIX = 'owner_';
  const LOOKUP_SUFFIX = '_lookup_failed';

  // The module's export surface, together
  // with the one PROGRAM LANE sentence and its selector, is assembled in its own factory so, like every
  // other nested helper here, it stays inside the wrapper's own-line budget instead of counting toward
  // it (docs/contributing/function-size.md). The exported shape is byte-for-byte the same.
  function buildApi() {
    // A PROGRAM LANE's approval refusal is its EM's business, never the owner's. `fallbackFor` swaps
    // this sentence in for the codes below when the outcome payload carries the optional
    // `program_lane: true` field — which the server must stamp (this file is a client; restart-gated —
    // public/ is a boot snapshot). The registry rows stay frozen and 5-field; the selector is the only
    // place the variant is chosen.
    const PROGRAM_LANE_FALLBACK = "This lane's EM answers it; it is waiting in the EM's session.";
    const PROGRAM_LANE_CODES = Object.freeze(['invalid_approval_request']);

    /**
     * The owner-facing sentence for one code, reading the optional `program_lane: true` field off
     * the outcome payload. A program lane's refusal names its EM; every other code keeps the registry's
     * own `fallback`. Returns '' for an unregistered code, exactly as the missing `spec` would.
     * @param {string} code
     * @param {{program_lane?:boolean}} [opts]
     * @returns {string}
     */
    function fallbackFor(code, opts) {
      const spec = specFor(code);
      if (!spec) return '';
      if (opts && opts.program_lane === true && PROGRAM_LANE_CODES.includes(String(code))) return PROGRAM_LANE_FALLBACK;
      return spec.fallback;
    }

    return Object.freeze({
      CODES,
      SETTLE_DEADLINE_MS,
      SEND_DEADLINE_MS,
      RECONCILE_SCHEDULE_MS,
      AUTO_RETRY_MAX_ATTEMPTS,
      AUTO_RETRY_MAX_MS,
      PROGRAM_LANE_FALLBACK,
      specFor,
      fallbackFor,
      outcomeFor,
    });
  }

  const SETTLE_DEADLINE_MS = 45_000;   // The server settles every receipt within this of created_at
  const SEND_DEADLINE_MS = 40_000;     // Exceeds the forward ceiling (30 s) plus choice frame gaps
  const RECONCILE_SCHEDULE_MS = Object.freeze([0, 2000, 5000, 10000, 20000]);
  const AUTO_RETRY_MAX_ATTEMPTS = 6;
  const AUTO_RETRY_MAX_MS = 600_000;   // (10 min)

  /** The spec for a code, or null when the code is unregistered. */
  function specFor(code) {
    const key = typeof code === 'string' ? code : String(code == null ? '' : code);
    if (!key) return null;
    const row = CODES[key];
    if (row) return row;
    if (key.startsWith(OWNER_PREFIX)) return OWNER_PREFIX_SPEC;
    if (key.endsWith(LOOKUP_SUFFIX)) return LOOKUP_SUFFIX_SPEC;
    return null;
  }

  /**
   * The outcome vocabulary for one answer.
   *   ok === true                            → 'delivered'
   *   code === 'remote_command_unresolved'   → 'pending'
   *   receiptState in {'reserved','unknown'} → 'pending'
   *   otherwise                              → 'not_delivered'
   */
  function outcomeFor({ ok, code, inputEffect, receiptState } = {}) {
    if (ok === true) return 'delivered';
    if (code === 'remote_command_unresolved') return 'pending';
    if (receiptState === 'reserved' || receiptState === 'unknown') return 'pending';
    return 'not_delivered';
  }

  // Built once, after every const and helper it closes over is declared.
  const api = buildApi();
  // The phone reads the browser global (public/m/index.html loads this before the phone scripts); the
  // server and the node tests read module.exports. Exactly the wrapper of this module's siblings
  // (public/js/core/provider-user-context-patterns.js): a literal `window.NAME =` for the phone shell,
  // `module.exports` for Node — `window` is undefined under Node, so the two never clash.
  if (typeof window !== 'undefined') window.CTMRemoteOutcomeCodes = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();

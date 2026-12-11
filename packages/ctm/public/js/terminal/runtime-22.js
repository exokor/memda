// "A modal that opens over a focused terminal owns focus." DOM focus is the ONE source of
// truth for "who owns keys" -- this file adds no registry, no state, and does not touch or
// weaken `_ctmOverlayOwnsEscape`/`_terminalEscapeClaimedByOverlay` (runtime-13.js), which stay
// exactly as they landed and now double as the regression detector for this fix: once an
// opener calls `_focusModalPanel()` before the user can press a key, the beacon should
// stop firing for that modal (the guard only fires when something opened a modal without
// moving focus into it).
//
// `_focusModalPanel(modalEl)` moves DOM focus into a modal panel that was just revealed:
// focus the first focusable descendant if one exists, otherwise make the panel itself
// focusable (`tabindex="-1"`, matching the standard "programmatically focusable container
// with no natural tab stop" pattern) and focus that. Returns whether focus moved so a caller
// can tell a no-op (e.g. `modalEl` missing) from success.
function _focusModalPanel(modalEl) {
  if (!modalEl || typeof modalEl.querySelector !== 'function') return false;
  var target = modalEl.querySelector('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
  if (target && typeof target.focus === 'function') {
    target.focus();
    return true;
  }
  if (typeof modalEl.setAttribute !== 'function' || typeof modalEl.focus !== 'function') return false;
  modalEl.setAttribute('tabindex', '-1');
  modalEl.focus();
  return true;
}

// This table moved here verbatim
// from public/index.html, which is exactly at its file-size ceiling. The freed lines are intentional
// headroom. Loaded as a classic script before the dashboard's inline script, so the
// top-level `const` is a shared global; every reader uses it inside a function that runs later.
// Cause-specific, non-alarming copy for the enumerated deterministic resume_blocked reason
// codes the server can send (see server.js markSessionResumeBlocked / _notifyResumePreflightFailure).
// Branch ONLY on `msg.code` here — never on message text — so this stays correct even if the
// human-readable message wording changes server-side. An unrecognized code (contract drift, or a
// code we haven't special-cased yet) falls back to the same honest red failure banner
// onSessionRestoreFailed already renders, rather than inventing false calm.
const RESUME_BLOCKED_COPY = {
  missing_claude_transcript: {
    tone: 'info',
    title: "This session's transcript is gone from this machine.",
    body: 'The file was removed before CTM stored any of its prompts (Claude Code deletes transcripts older than '
      + 'its retention period, 30 days by default). There is nothing to resume; start a fresh session in the same folder.',
  },
  missing_codex_rollout: {
    tone: 'info',
    title: "This session's transcript is gone from this machine.",
    body: 'The file was removed before CTM stored any of its prompts. There is nothing to resume; '
      + 'start a fresh session in the same folder.',
  },
  agent_cli_not_found: {
    tone: 'warn',
    title: 'The agent CLI isn’t available on this host.',
    body: 'CTM could not find the CLI needed to resume this session on this machine. '
      + 'Install it (or fix PATH), then reload — or start fresh here.',
  },
  resume_exit_loop: {
    tone: 'warn',
    title: 'This session could not finish resuming.',
    body: '',
  },
  // The create path's defensive name for a resume that never became ready but carried
  // no explicit code (lib/session-create/response.js defer -> deferBlockForExit rule 1). Same truth
  // as the resume_* entries around it; without this entry the enforcement test in
  // tests/restore-failed-presentation.test.js found the block had no renderer at all.
  resume_failed: {
    tone: 'warn',
    title: 'This session could not finish resuming.',
    body: '',
  },
  resume_no_frame: {
    tone: 'warn',
    title: 'The session never painted a usable screen.',
    body: '',
  },
  resume_no_output: {
    tone: 'warn',
    title: 'The agent did not respond while resuming.',
    body: 'It may be waiting on authentication, blocked by configuration, or unavailable on this host.',
  },
  // Mixed-version compatibility: current servers normalize this internal
  // lifecycle reason to resume_no_output before it reaches the browser.
  no_provider_output: {
    tone: 'warn',
    title: 'The agent did not respond while resuming.',
    body: 'It may be waiting on authentication, blocked by configuration, or unavailable on this host.',
  },
  // Compatibility for a server from before the resume lifecycle became provider-neutral.
  codex_no_output: {
    tone: 'warn',
    title: 'Codex did not respond while resuming.',
    body: 'It may be waiting on authentication, blocked by configuration, or unavailable on this host.',
  },
  restore_retries_exhausted: {
    tone: 'warn',
    title: 'CTM could not prepare this session after several tries.',
    body: 'The launch planner kept timing out. Retry now, or start fresh here.',
  },
  // The two exit-truth codes `deferBlockForExit` (lib/resume-blocked-wire.js) can
  // return. Without these the create-path defer fell through to the retryable "Preparing session…"
  // cover with nothing the user could resolve.
  session_crash_loop: {
    tone: 'warn',
    title: 'This session kept exiting and CTM stopped restarting it.',
    body: 'The agent exited with an error after automatic restarts. Retry now, or start fresh here.',
  },
  session_crashed: {
    tone: 'warn',
    title: 'This session exited with an error.',
    body: 'Retry now, or start fresh here.',
  },
  // The honest code for a
  // non-shell session whose session host CTM took down. Informational, never a failure.
  session_host_lost: {
    tone: 'info',
    title: 'This session stopped when CTM restarted its session host.',
    body: 'Nothing in the session failed. Retry now to start it again, or start fresh here.',
  },
};

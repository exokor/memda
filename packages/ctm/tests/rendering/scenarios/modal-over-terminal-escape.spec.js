'use strict';

// A modal that opens over a focused terminal must own DOM focus. Reproduced live on a dev instance:
// `#coding-agent-hooks-modal` opened over a still-focused terminal, so every
// key kept going to the PTY and Escape was swallowed by the overlay guard (`_ctmOverlayOwnsEscape`
// / `_terminalEscapeClaimedByOverlay`, runtime-13.js) instead of the modal ever taking focus.
//
// This pins the fix end-to-end through the real browser + a real PTY: opening the modal moves
// focus into it (`_focusModalPanel`, runtime-22.js); Escape still closes the modal (via the
// document-level `.modal-overlay:not(.hidden)` handler, unrelated to focus) but the byte never
// reaches the PTY; typing afterwards still reaches the PTY (no permanent focus trap); and the
// regression-detector beacon never fires, because the terminal never had focus when Escape
// landed, so its own key handler was never even invoked for the keystroke.
//
// Pattern follows tests/rendering/scenarios/hidden-return-typing.spec.js (fixture PTY + reading
// /api/sessions/:id/diagnostics for the beacon row) and openCTM()'s existing stub/restore
// convention for `showCodingAgentHookSetupDialog` (terminal-helpers.js), which every OTHER
// render spec relies on staying a no-op so this exact modal never steals focus from unrelated
// assertions.

const { test, expect } = require('@playwright/test');
const {
  openCTM,
  createSession,
  installRenderIsolation,
  waitForTerminalOutput,
  getTerminalText,
  getBaseURL,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

// Reports the exact byte value of everything the PTY receives, rather than a blind echo --
// a bare ESC (0x1b) does not render a visible glyph, so "no echoed ESC" has to be checked
// against a byte-identifying token, not screen text.
const FIXTURE_SRC = [
  'process.stdin.setRawMode(true);',
  'process.stdin.resume();',
  'process.stdout.write("MODAL_FOCUS_FIXTURE_READY\\n");',
  'process.stdin.on("data", (chunk) => {',
  '  for (const b of chunk) process.stdout.write("B" + b.toString(16).padStart(2, "0") + " ");',
  '});',
].join(' ');

test('opening the coding-agent-hooks modal over a focused terminal moves focus into it -- Escape closes the modal without leaking to the PTY, typing afterwards still reaches the PTY, and the guard beacon never fires', async ({ page }) => {
  test.setTimeout(60_000);
  await openCTM(page);

  const sessionId = await createSession(page, 'node', ['-e', FIXTURE_SRC], {
    readyText: 'MODAL_FOCUS_FIXTURE_READY',
  });

  // Sanity: the terminal has real DOM focus and the PTY is reachable before the modal ever
  // opens (isolates the coming assertions to the modal-focus fix, not session setup).
  await page.evaluate((sid) => {
    const s = window._ctmState.sessions.get(sid);
    if (s && s.term) s.term.focus();
  }, sessionId);
  await page.waitForFunction(() => {
    const active = document.activeElement;
    return !!(active && active.closest('.xterm'));
  });

  // openCTM() stubs showCodingAgentHookSetupDialog to a no-op so it can't hijack focus in
  // every OTHER render spec (terminal-helpers.js). Restore the real implementation for this
  // spec, which exists to exercise exactly that function.
  await page.evaluate(() => {
    if (window.__ctmOriginalShowCodingAgentHookSetupDialog) {
      showCodingAgentHookSetupDialog = window.__ctmOriginalShowCodingAgentHookSetupDialog;
    }
  });

  // Open the live culprit programmatically -- the same call site models-tab.js wires to a real
  // "Enable live status" button. 'claude-code' is a real preset so the async plan-install
  // preview resolves instead of falling through the "every agent errored" path, which would
  // auto-close the dialog before any assertion could run.
  await page.evaluate(() => { showCodingAgentHookSetupDialog(['claude-code'], {}); });

  // Wait for the SECOND render (the real plan preview, not the "Loading install preview..."
  // placeholder) -- _focusModalPanel() is called again there (models-tab.js) precisely because
  // that innerHTML swap would otherwise drop whatever focus the first call moved in.
  await page.waitForSelector('#coding-agent-hooks-modal #coding-agent-hooks-enable', { state: 'attached' });

  const activeInModal = await page.evaluate(() => {
    const overlay = document.getElementById('coding-agent-hooks-modal');
    return !!(overlay && !overlay.classList.contains('hidden') && document.activeElement && overlay.contains(document.activeElement));
  });
  expect(activeInModal, 'DOM focus must be inside the modal once it is open').toBe(true);

  // Escape: closes the modal (document-level `.modal-overlay:not(.hidden)` handler) without
  // ever reaching xterm's own key handler, because the terminal does not have focus.
  await page.keyboard.press('Escape');

  const overlayHiddenAfterEscape = await page.evaluate(() => {
    const overlay = document.getElementById('coding-agent-hooks-modal');
    return !!(overlay && overlay.classList.contains('hidden'));
  });
  expect(overlayHiddenAfterEscape, 'Escape must close the modal').toBe(true);

  const textAfterEscape = await getTerminalText(page, sessionId);
  expect(textAfterEscape, 'the PTY must not have echoed a B1b token (ESC, 0x1b) from the Escape keypress').not.toMatch(/B1b\b/);

  // Typing afterwards must still reach the PTY -- proves this is a focus move, not a
  // permanent trap, and that xterm's Escape-forwarding contract is otherwise untouched
  // (tests/terminal-escape-overlay-guard.test.js pins that half at the source level).
  await page.evaluate((sid) => {
    const s = window._ctmState.sessions.get(sid);
    if (s && s.term) s.term.focus();
  }, sessionId);
  await page.keyboard.press('z');
  await waitForTerminalOutput(page, 'B7a', { sessionId }); // 'z' === 0x7a

  // Regression detector: the beacon that fires when xterm's OWN key handler is
  // asked about Escape while an overlay is open never fires at all here, because the terminal
  // never had focus when Escape was pressed -- xterm's handler was never invoked for that
  // keystroke in the first place.
  const diagResponse = await page.request.get(
    `${getBaseURL()}/api/sessions/${encodeURIComponent(sessionId)}/diagnostics`,
  );
  const diagBody = diagResponse.ok() ? await diagResponse.json() : { diagnostics: [] };
  const escapeClaimedRows = (diagBody.diagnostics || []).filter(
    (d) => d.type === 'client-terminal-escape-claimed-by-overlay',
  );
  expect(
    escapeClaimedRows,
    `unexpected client-terminal-escape-claimed-by-overlay rows: ${JSON.stringify(escapeClaimedRows)}`,
  ).toHaveLength(0);
});

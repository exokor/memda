// @ts-check
// The phone-slash acceptance walks over the fixture lane (tests/fixtures/slash-command-agent/claude) at
// 390x844, phone UI only -- type in the phone composer, tap the card's own rows, use the key bar and
// the card's text row. Two families:
//
//   * The reopened-card / reloaded-phone lockout. A phone card that re-opens for the SAME session must keep the server's screen-input ack
//     (`public/m/prompt-card.js` `state.lastInputSeq`), so the next deliberate tap carries
//     `after_input_seq` and the server's `screen_input_repeat` guard (lib/api/remote-screen-input.js)
//     writes it instead of refusing it forever.
//   * The acceptance walk: `/status`, `/model`, the 390x844 evidence
//     screenshots, tap-to-feedback and the 30-tap storm. `/login` is not
//     driven here -- the fixture's faithful "Select login method:" picker trips lib/login-tripwire.js,
//     which SIGKILLs a sandbox-guarded session that prints it (its evidence was recorded
//     separately).
//
// Every assertion is on the fixture's own printed output, the card's own sent log (`state.sent`, already
// stamped with `after_input_seq`), the SERVER's own answer to the phone's POST
// (`page.__ctmSlashPhone.remoteResults`), or the phone's own delivery receipts
// (`GET /api/remote/submissions`). Nothing is timed to synchronize; every wait is on state.
//
//   * Case A -- `/model` -> tap a row (commits) -> `/model` again -> tap the SAME row. The reopened
//     card must still carry the first write's `input_seq`, and the fixture must print a SECOND
//     `Set model to claude-fake-haiku-4`. On main `open()` cleared the ack, so the second tap reached
//     the server with no `after_input_seq` against the SAME picker validator and was refused
//     `screen_input_repeat` (or was swallowed by the outbox's `actionKey` de-dup, because `open()`
//     also zeroed `state.taps`) -- the fixture printed nothing a second time.
//   * Case B -- `/model` -> tap a row -> RELOAD the phone page -> `/model` -> tap the SAME row. The
//     reload genuinely drops the ack, so the first tap MAY be refused `screen_input_repeat` (its
//     refusal carries `input_seq`); a deliberate SECOND tap must be written and print the line. Nothing
//     here auto-resends the refused frame -- the owner's next tap is the retry.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const { waitFor } = require('../../../../../tools/wait-for');
const { openCTM, installRenderIsolation, sendInput, waitForTerminalOutput } = require('../helpers/terminal-helpers');
const devServer = require('../helpers/dev-server');
const {
  READY_MARKER,
  STEP_TIMEOUT_MS,
  startSlashAgentDevServer,
  openPhone,
  sendPhoneComposer,
  waitForPhoneTailText,
  waitForRemoteOutcome,
  remoteOutcomeOf,
  capturePhoneScreenshot,
  writeEvidenceFile,
  phoneSubmissions,
  phoneCardState,
  phoneBannerVisible,
  phoneTailContains,
  installCardRowTapProbe,
  readCardRowTapProbe,
  readCardRowTapProbeDiag,
  logCardAfterCommit,
  logPhoneTapMiss,
  tapCardOptionRow,
  readDesktopTerminalTail,
  installCardWriteProbe,
  readCardWriteProbe,
} = require('../helpers/slash-agent-phone');

// The render isolation is registered FIRST and exactly once (tools/render-spec-lint.js), before any
// test.describe/hook. That puts the pair's boot on dev-server.js's default `claude` fixture, so
// startSlashAgentDevServer() pays exactly one restart to publish tests/fixtures/slash-command-agent as
// `claude` and then verifies the published bytes itself.
installRenderIsolation(test);

// A hang guard, not a verdict: the walk waits on frames and may pay one harness restart
// (restartServerBudgetMs()) plus a boot before its first assertion.
const SLASH_PHONE_BUDGET_MS = devServer.restartServerBudgetMs() + 120_000;

// The acceptance walk asks for "a screenshot at 390x844". openPhone()'s phone context is 390x844 CSS px at a
// deviceScaleFactor of 2 (780x1688 px PNGs); the tests that capture evidence ask for 1, so each
// PNG on disk is exactly 390x844.
const PHONE_SHOT_OPTIONS = Object.freeze({ deviceScaleFactor: 1 });

// The fixture's `/model` picker (tests/fixtures/slash-command-agent/claude `modelPickerLines`) starts on
// MODELS[1]; one arrow down selects MODELS[2], and Enter commits it and prints this line. The picker's
// detected rows are the four model NAMES, so the server's weak validator for the picker is the same on
// the first and every later `/model` -- which is exactly why the ack (not the payload) decides.
const TAPPED_ROW_INDEX = 2;
const TAPPED_MODEL = 'claude-fake-haiku-4';
const COMMIT_LINE = `Set model to ${TAPPED_MODEL}`;

test.describe('slash-command fixture / phone ack across a re-open', () => {
  // Case A: the reopened card keeps the ack, so the second identical row tap is WRITTEN.
  test('Case A: a same-session re-open keeps the ack, so the second /model row tap is written', async ({ page, browser }) => {
    test.setTimeout(SLASH_PHONE_BUDGET_MS);
    const server = await startSlashAgentDevServer(test.info(), { page });
    let phone = null;
    try {
      await openCTM(page);
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-case-a-'));
      const sessionId = await server.createSession({ cwd });
      phone = await openPhone(browser, server.url, sessionId);
      await waitForPhoneTailText(phone, READY_MARKER);

      // 1. `/model` from the phone's own composer opens the card by itself on the picker screen.
      await openPickerThroughPhone(phone);
      expect(await selectedOptionIndex(phone), 'the fixture starts on MODELS[1]').toBe(1);

      // 2. tap MODELS[2]. The picker commits, the fixture prints the line, and the card records the
      //    write's own `input_seq` (the server stamps EVERY result, refusals included).
      const firstSeq = await tapRowAndExpectWritten(phone, { from: 0 });
      await waitForPhoneTailText(phone, COMMIT_LINE);
      expect(countTailTextOccurrences(phone, COMMIT_LINE), 'exactly one commit line so far').toBe(1);

      // 3. `/model` AGAIN, the same way: the card re-opens for the SAME session, so the ack must
      //    survive it (the re-open fix). Before the fix `open()` cleared `state.lastInputSeq` here.
      await openPickerThroughPhone(phone);
      expect(await selectedOptionIndex(phone)).toBe(1);

      // 4. tap the SAME row again. The card's own sent log must carry the ack it kept, and the SERVER
      //    must WRITE it (`ok: true`, not `screen_input_repeat`) -- read from the server's own answer.
      const sendsBefore = (await cardScreenSends(phone)).length;
      const secondSeq = await tapRowAndExpectWritten(phone, { from: 1 });
      expect(secondSeq, 'the second write advances the seq').toBe(firstSeq + 1);
      const sends = await cardScreenSends(phone);
      const secondSend = sends.slice(sendsBefore).find((entry) => entry.keys && entry.keys.includes('down'));
      expect(secondSend, `the second tap's envelope is in the card's sent log: ${JSON.stringify(sends)}`).toBeTruthy();
      expect(secondSend.hasAck, `the reopened card's tap must carry after_input_seq: ${JSON.stringify(secondSend)}`).toBe(true);
      expect(Number(secondSend.afterInputSeq)).toBe(firstSeq);

      // 5. and the fixture printed a SECOND commit line -- the tail text is the whole screen, so both
      //    lines are on it. On main the second tap wrote nothing and this never reaches 2.
      await waitFor(() => countTailTextOccurrences(phone, COMMIT_LINE) >= 2,
        { timeoutMs: STEP_TIMEOUT_MS, label: 'a second "Set model to claude-fake-haiku-4" line' });
    } finally {
      if (phone) await phone.context().close().catch(() => { /* expected: context may already be gone */ });
      server.stop();
    }
  });

  // Case B: a genuinely ack-free phone (a reload) may be refused once, and its next tap is written.
  test('Case B: a reloaded phone may be refused once, and its next tap is written', async ({ page, browser }) => {
    test.setTimeout(SLASH_PHONE_BUDGET_MS);
    const server = await startSlashAgentDevServer(test.info(), { page });
    let phone = null;
    try {
      await openCTM(page);
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-case-b-'));
      const sessionId = await server.createSession({ cwd });
      phone = await openPhone(browser, server.url, sessionId);
      await waitForPhoneTailText(phone, READY_MARKER);

      // 1. one commit BEFORE the reload, so the server's `_lastWritten` row holds the picker validator.
      await openPickerThroughPhone(phone);
      await tapRowAndExpectWritten(phone, { from: 0 });
      await waitForPhoneTailText(phone, COMMIT_LINE);
      expect(countTailTextOccurrences(phone, COMMIT_LINE)).toBe(1);

      // 2. RELOAD the phone page: the card's client state (and the ack) is genuinely gone, while the
      //    server's guard row survives. Re-open the detail view through the page's own test seam.
      await reloadPhoneDetail(phone, sessionId);
      await waitForPhoneTailText(phone, READY_MARKER);

      // 3. `/model` again -> a fresh picker at MODELS[1] with the SAME validator, and no ack.
      await openPickerThroughPhone(phone);
      expect(await selectedOptionIndex(phone)).toBe(1);

      // 4. tap the same row: the first tap may be refused `screen_input_repeat` (its refusal names the
      //    seq to echo); a deliberate SECOND tap must be written and print the line. Nothing auto-resends
      //    the refused frame, so the retry can only be the owner's own next tap.
      const outcomes = await tapRowUntilNewCommit(phone, { tries: 2 });
      const written = outcomes.filter((outcome) => outcome.ok === true);
      expect(written.length, `a deliberate tap must be written: ${JSON.stringify(outcomes)}`).toBeGreaterThanOrEqual(1);
      for (const refused of outcomes.filter((outcome) => outcome.error === 'screen_input_repeat')) {
        expect(Number.isInteger(Number(refused.input_seq)), `a refusal names the seq to echo: ${JSON.stringify(refused)}`).toBe(true);
      }
      await waitFor(() => countTailTextOccurrences(phone, COMMIT_LINE) >= 2,
        { timeoutMs: STEP_TIMEOUT_MS, label: 'a commit line after the reload' });
    } finally {
      if (phone) await phone.context().close().catch(() => { /* expected: context may already be gone */ });
      server.stop();
    }
  });
});

// ── acceptance walk ────────────────
// The 390x844 acceptance walk over the fixture session: `/status`, `/model`,
// tap-to-feedback and the tap storm. Every step goes through the PHONE's own UI (type in
// the composer, tap the card's rows, use the key bar) and asserts on what the phone drew or what the
// server sent -- never on `window.CTMPromptCard.*` behaviour, except to READ state for an assertion.
//
// `/login` is deliberately NOT driven here: the fixture's faithful "Select login method:"
// picker matches lib/login-tripwire.js's `claude-login-picker` pattern, and a sandbox-guarded instance
// SIGKILLs the session that prints it (see mobile-screen-sheet.spec.js's header and the fixture README).
// That walk was recorded earlier on a dev CTM with the documented CTM_SANDBOX_CLI_GUARD=0
// control.
test.describe('slash-command fixture / phone -- acceptance walk', () => {
  // `/status` typed in the PHONE composer. The card opens BY ITSELF, the panel is
  // drawn in it, the phone's delivery receipt for that send settles `accepted_by_terminal`, and ONE
  // Close returns the CLI to ready and hides the card. The screen-less reflex must NOT close this
  // card: `/status` draws a panel, so the send is never a screen-less one.
  test('a phone /status opens the card, the panel shows, the receipt is accepted_by_terminal, Close settles', async ({ page, browser }) => {
    test.setTimeout(SLASH_PHONE_BUDGET_MS);
    const server = await startSlashAgentDevServer(test.info(), { page });
    let phone = null;
    try {
      await openCTM(page);
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-slash-status-'));
      const sessionId = await server.createSession({ cwd });
      phone = await openPhone(browser, server.url, sessionId, PHONE_SHOT_OPTIONS);
      const ready = await waitForPhoneTailText(phone, READY_MARKER);
      expect(ready.text).toContain(READY_MARKER);

      // The owner's own path: type the slash command into the PHONE composer and tap Send.
      await sendPhoneComposer(phone, '/status');

      // The card opens BY ITSELF and the status panel is visible in it. `/status` draws a
      // boxed panel with no detected option rows, so the card's body is the terminal pane by default.
      await expect(phone.locator('#prompt-card')).toBeVisible({ timeout: SLASH_PHONE_BUDGET_MS });
      const grid = phone.locator('#prompt-card .screen-grid');
      await expect(grid).toContainText('Status');
      await expect(grid).toContainText('Esc to close');
      await capturePhoneScreenshot(phone, 'status-panel.png'); // the 390x844 evidence shot

      // The phone's delivery receipt for that send settles `accepted_by_terminal`, read the
      // phone's own way — the authenticated `GET /api/remote/submissions` the detail view already polls
      // (public/m/app.js loadRemoteSubmissions), through the page's own test seam.
      await expect.poll(
        async () => (await phoneSubmissions(phone, sessionId)).some((row) => row.status === 'accepted_by_terminal' && row.preview.includes('/status')),
        { timeout: SLASH_PHONE_BUDGET_MS },
      ).toBe(true);
      const accepted = (await phoneSubmissions(phone, sessionId)).find((row) => row.preview.includes('/status'));
      expect(accepted.status).toBe('accepted_by_terminal');

      // ONE Close (the card's own control) settles `closed`, the fixture dismisses its panel, and
      // the card hides. The card was still open here, so the screen-less reflex did not fire for a panel screen.
      await phone.locator('#prompt-card .prompt-close').click();
      await phone.waitForFunction(() => window.CTMPromptCard.__state().closeState === 'closed', null, { timeout: SLASH_PHONE_BUDGET_MS });
      await waitForPhoneTailText(phone, 'Status dialog dismissed');
      await expect(phone.locator('#prompt-card')).toBeHidden();
    } finally {
      if (phone) await phone.context().close().catch(() => { /* expected: context may already be gone */ });
      server.stop();
    }
  });

  // The `/model` walk. THE PATH THE FIXTURE'S SCREEN SUPPORTS IS A ROW TAP:
  // the fixture's picker enables NO SGR mouse (`screen.modes.mouse.encoding` is not `sgr`), so the
  // detector's row tap degrades to the arrow delta + Enter in ONE envelope
  // (public/js/core/phone-prompt.js `keysForRow`: selected row 1 -> row 2 is `['down','enter']`). The
  // picker starts on MODELS[1] (claude-fake-sonnet-4); tapping row 2 (claude-fake-haiku-4) moves the
  // selection there and commits, and the fixture prints `Set model to claude-fake-haiku-4`.
  //
  // The assertion is on the PRINTED LINE, which is what this check names. The moved inverse-video highlight
  // is deliberately NOT asserted after the tap: CTM emits a tail frame only on a text/rows change, so an
  // attribute-only highlight repaint never reaches the phone (see the tap-to-feedback note). The COMMIT line is a
  // text change, so it does.
  test('a tap on the /model picker row prints Set model to claude-fake-haiku-4', async ({ page, browser }) => {
    test.setTimeout(SLASH_PHONE_BUDGET_MS);
    const server = await startSlashAgentDevServer(test.info(), { page });
    let phone = null;
    try {
      await openCTM(page);
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-slash-model-'));
      const sessionId = await server.createSession({ cwd });
      phone = await openPhone(browser, server.url, sessionId, PHONE_SHOT_OPTIONS);
      await waitForPhoneTailText(phone, READY_MARKER);

      await sendPhoneComposer(phone, '/model');
      await expect(phone.locator('#prompt-card')).toBeVisible({ timeout: SLASH_PHONE_BUDGET_MS });
      // The picker's rows are the card's own option list; the fixture's start row is MODELS[1].
      const rows = phone.locator('#prompt-card .prompt-option');
      await expect(rows).toHaveCount(4);
      expect(await phone.evaluate(() => Array.from(document.querySelectorAll('#prompt-card .prompt-option')).map((n) => String(n.textContent || '').trim()))).toEqual(
        ['claude-fake-opus-4', 'claude-fake-sonnet-4', 'claude-fake-haiku-4', 'claude-fake-4-1m'],
      );
      expect(await selectedOptionIndex(phone), 'the fixture starts on MODELS[1]').toBe(1);
      await capturePhoneScreenshot(phone, 'model-picker.png'); // the 390x844 evidence shot

      // Tap the next row (claude-fake-haiku-4). The phone sends the arrow delta + Enter in ONE
      // envelope, the fixture commits and prints the line — the causal barrier that the byte survived the
      // round trip.
      await tapCardOptionRow(phone, TAPPED_ROW_INDEX);
      await expect(phone.locator('#prompt-card .screen-grid')).toContainText(COMMIT_LINE);
      // A card the phone AUTO-opened for a slash window hides itself once the session
      // RETURNS to ready. The row tap commits the picker, the fixture prints the line and returns to its
      // idle footer, so the card hides — this is the READY path, NOT the screen-less reflex
      // (the picker was an interactive screen, which marks `screenSeen` and disarms that reflex).
      await expect(phone.locator('#prompt-card')).toBeHidden({ timeout: STEP_TIMEOUT_MS });
      expect((await phoneCardState(phone)).open).toBe(false);
    } finally {
      if (phone) await phone.context().close().catch(() => { /* expected: context may already be gone */ });
      server.stop();
    }
  });

  // The remaining 390x844 screenshots — the card that a phone slash send opened by itself
  // And the slim banner for a DESKTOP-driven screen the phone did not trigger.
  // Screenshots land in the lane's gitignored evidence dir; no PNG is committed.
  test('390x844 screenshots of the slash-sent card and the desktop-driven banner', async ({ page, browser }) => {
    test.setTimeout(SLASH_PHONE_BUDGET_MS);
    const server = await startSlashAgentDevServer(test.info(), { page });
    let phone = null;
    try {
      await openCTM(page);
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-slash-shots-'));
      const sessionId = await server.createSession({ cwd });
      phone = await openPhone(browser, server.url, sessionId, PHONE_SHOT_OPTIONS);
      await waitForPhoneTailText(phone, READY_MARKER);

      // (1) the slash-sent card: a phone slash send auto-opens it.
      await sendPhoneComposer(phone, '/status');
      await expect(phone.locator('#prompt-card')).toBeVisible({ timeout: SLASH_PHONE_BUDGET_MS });
      await expect(phone.locator('#prompt-card .screen-grid')).toContainText('Esc to close');
      await capturePhoneScreenshot(phone, 'slash-sent-card.png');
      await phone.locator('#prompt-card .prompt-back').click();
      await expect(phone.locator('#prompt-card')).toBeHidden();

      // (2) the desktop-driven banner: the screen is opened from the DESKTOP side, so no phone send is in its window.
      const cwd2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-slash-banner-'));
      const sessionId2 = await server.createSession({ cwd: cwd2 });
      await phone.evaluate((id) => window.__CTM_MOBILE_TEST__.openDetail(id), sessionId2);
      await sendInput(page, '/model\r');
      await waitForTerminalOutput(page, 'Select model:', { sessionId: sessionId2 });
      await expect.poll(() => phoneBannerVisible(phone), { timeout: SLASH_PHONE_BUDGET_MS }).toBe(true);
      await capturePhoneScreenshot(phone, 'desktop-screen-banner.png');
    } finally {
      if (phone) await phone.context().close().catch(() => { /* expected: context may already be gone */ });
      server.stop();
    }
  });

  // Local tap-to-feedback over >= 20 taps on the fixture's /model picker, on
  // the path the criterion itself allows — ROW TAPS ("row taps or key bar arrows"). The fixture's picker is a
  // detected option block (4 rows), so its rows are real tap targets, and the card defines the phone's
  // feedback for a row tap as "marks the row pending at once (client, same frame)" and then "settles …
  // on the next frame whose fingerprint differs". Two in-page numbers per tap, both from a `performance.now()`
  // stamp taken in a capture-phase click listener with a MutationObserver as the wake (no polling):
  //   * `pendingMs` — the tap-to-feedback quantity: click -> the card's first repaint, which marks the tapped row
  //     as the new highlighted (pending) row;
  //   * `settleMs`  — the round trip: click -> the first frame-driven repaint of the card.
  //
  // Each measured tap must be a WRITE the server accepted (`ok: true`) — this test never retries past a
  // refusal; a refused tap would fail here rather than be papered over. A row tap COMMITS the model (the
  // fixture's picker exits) and the fixture resets its picker to MODELS[1] on every `/model`, so each
  // measured tap is the first tap of a clean picker — but a repeated row prints the same line, so each
  // tap targets a DIFFERENT row (the probe needs the change).
  test('tap-to-feedback over 20 written row taps on the /model picker', async ({ page, browser }) => {
    test.setTimeout(SLASH_PHONE_BUDGET_MS);
    const server = await startSlashAgentDevServer(test.info(), { page });
    let phone = null;
    try {
      await openCTM(page);
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-slash-latency-'));
      const sessionId = await server.createSession({ cwd });
      phone = await openPhone(browser, server.url, sessionId, PHONE_SHOT_OPTIONS);
      await waitForPhoneTailText(phone, READY_MARKER);

      await sendPhoneComposer(phone, '/model');
      await expect(phone.locator('#prompt-card')).toBeVisible({ timeout: SLASH_PHONE_BUDGET_MS });
      await phone.locator('#prompt-card .prompt-pane-toggle').click();
      await expect(phone.locator('#prompt-card .screen-grid')).toContainText('Select model:');

      await installCardRowTapProbe(phone); // re-armable; also (re)installs the observer on the live root

      const TAPS = 20;
      const ROW_CYCLE = [0, 2, 3, 1]; // consecutive taps name DIFFERENT models, so the pane text always changes
      for (let i = 0; i < TAPS; i += 1) {
        const rowIndex = ROW_CYCLE[i % ROW_CYCLE.length];
        const label = (await readCardRowTapProbe(phone)).optionTexts[rowIndex];
        // ONE screen input in flight — release the previous tap before this one (a newer frame or
        // PHONE_PROMPT_IN_FRAME_SETTLE_MS), else the phone itself refuses it `screen_input_repeat`.
        await waitForCardInputReleased(phone);
        const from = screenKeyOutcomeCount(phone);
        await tapCardOptionRow(phone, rowIndex);
        // This measured tap must be a WRITE the server accepted — never a refusal we retried past.
        const outcome = await waitForRemoteOutcome(phone, 'session.screen_keys', { from });
        expect(outcome.ok, `tap ${i} (row ${rowIndex} = ${label}) must be WRITTEN, not refused: ${JSON.stringify(outcome)}`).toBe(true);
        // The observer records both numbers; wait (bounded, on the probe itself) for this cycle to close.
        try {
          await expect.poll(async () => (await readCardRowTapProbe(phone)).taps.length, { timeout: STEP_TIMEOUT_MS }).toBe(i + 1);
        } catch (err) {
          // Dump the probe's own counters (clicks seen, observer fires, in-flight record) AND the phone-side
          // reason (the session's submissions + the card/composer copy) on a miss — useful only on failure.
          const diag = await readCardRowTapProbeDiag(phone);
          console.log(`[slash-phone] tap-record miss i=${i} ${JSON.stringify(diag)}`);
          await logPhoneTapMiss(phone, sessionId, `i=${i}`);
          // Did the commit line reach the PHONE at all? (true + an unchanged pane = a repaint gap.)
          console.log(`[slash-phone] tap-miss tail check i=${i} label=${label} tailHasCommit=${await phoneTailContains(phone, `Set model to ${label}`)}`);
          console.log(`[slash-phone] tap-miss desktop tail i=${i} ${JSON.stringify(await readDesktopTerminalTail(page, sessionId))}`);
          throw err;
        }
        // The fixture committed that row's model and left the picker; put a fresh picker on screen next.
        await expect(phone.locator('#prompt-card .screen-grid')).toContainText(`Set model to ${label}`);
        if (i < TAPS - 1) await openModelPickerFromCard(phone);
      }

      const { taps } = await readCardRowTapProbe(phone);
      expect(taps.length).toBe(TAPS);
      // Every recorded tap must have both numbers (the observer only records a completed cycle).
      for (const tap of taps) expect(Number.isFinite(tap.pendingMs) && Number.isFinite(tap.settleMs)).toBe(true);
      const stat = (key) => {
        const sorted = taps.map((tap) => tap[key]).sort((a, b) => a - b);
        return {
          n: sorted.length,
          p50: sorted[Math.floor(sorted.length * 0.5)],
          p90: sorted[Math.ceil(sorted.length * 0.9) - 1],
          max: sorted[sorted.length - 1],
        };
      };
      const pending = stat('pendingMs');
      const settle = stat('settleMs');
      // Report the numbers whether or not they meet the p50 < 300 ms target — never tune to hit it.
      console.log(`[slash-phone] tap-to-feedback n=${pending.n} pending(p50/p90/max)=${pending.p50}/${pending.p90}/${pending.max}ms settle(p50/p90/max)=${settle.p50}/${settle.p90}/${settle.max}ms target(p50<300)=pending:${pending.p50 < 300 ? 'MEETS' : 'MISSES'} settle:${settle.p50 < 300 ? 'MEETS' : 'MISSES'}`);
      writeEvidenceFile('latency.json', JSON.stringify({ path: 'row-tap', n: pending.n, pending, settle, target: 'p50 < 300', taps }, null, 2));
      expect(Number.isFinite(pending.p50) && Number.isFinite(settle.p50)).toBe(true);
    } finally {
      if (phone) await phone.context().close().catch(() => { /* expected: context may already be gone */ });
      server.stop();
    }
  });

  // Meta ("tap storm"): 30 rapid ↓ taps on /model. Every write the phone emits either lands on
  // the frame it saw, or is refused with a server code — never a silent third outcome — and the final
  // highlighted row is asserted. Two observables, both through the phone's own UI:
  //   * the write/refusal split, from the card's `enqueue` seam and the outbox's own results;
  //   * the fixture's final SELECTION, revealed by tapping ⏎ afterwards: the fixture commits whatever its
  //     picker is on and prints `Set model to <name>`, so the printed name IS the final highlighted row.
  // `⏎` is used rather than reading the pane's inverse-video row because an attribute-only repaint never
  // reaches the phone (see the tap-to-feedback note). The fixture's picker CLAMPS at the last row (never wraps), so
  // a generic "count of landed downs mod 4" would not hold literally here; the assertion uses
  // the fixture's true rule and the deviation is reported.
  test('meta: a 30-tap ↓ storm on /model — every write lands or is refused', async ({ page, browser }) => {
    test.setTimeout(SLASH_PHONE_BUDGET_MS);
    const server = await startSlashAgentDevServer(test.info(), { page });
    let phone = null;
    try {
      await openCTM(page);
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-slash-storm-'));
      const sessionId = await server.createSession({ cwd });
      phone = await openPhone(browser, server.url, sessionId, PHONE_SHOT_OPTIONS);
      await waitForPhoneTailText(phone, READY_MARKER);

      await sendPhoneComposer(phone, '/model');
      await expect(phone.locator('#prompt-card')).toBeVisible({ timeout: SLASH_PHONE_BUDGET_MS });
      // The key bar lives INSIDE the terminal pane, which starts SHUT for a rows screen (and the grid's
      // `innerText` is empty while it is shut, so this must come first). A blind toggle would CLOSE an
      // already-open pane, so gate it on `isHidden()`.
      const pane = phone.locator('#prompt-card .prompt-terminal');
      if (await pane.isHidden().catch(() => false)) await phone.locator('#prompt-card .prompt-pane-toggle').click();
      await expect(pane).toBeVisible({ timeout: STEP_TIMEOUT_MS });
      const grid = phone.locator('#prompt-card .screen-grid');
      await expect(grid).toContainText('Select model:');

      await installCardWriteProbe(phone);

      // Start row: the card's own option list marks the frame's selected row (the option detector's
      // `selectedRow`), so this index is read off the frame the phone is looking at.
      const optionTexts = await phone.evaluate(() => Array.from(document.querySelectorAll('#prompt-card .prompt-option')).map((n) => String(n.textContent || '').trim()));
      const startIndex = await selectedOptionIndex(phone);
      expect(startIndex).toBe(1); // the fixture's own start row (MODELS[1] = claude-fake-sonnet-4)

      // 30 rapid ↓ taps: dispatch the clicks back-to-back, awaiting only the click itself (no per-tap
      // settle wait), which is the "rapid" abuse the storm describes.
      const tailsBefore = await tailFrameInfo(phone);
      const gridBefore = await phoneGridText(phone);
      const down = phone.locator('#prompt-card .prompt-key[data-screen-key="down"]');
      // A bounded click is the hang guard: a key the pane never shows fails in STEP_TIMEOUT_MS, not after
      // the whole test budget. The catch names the exact state on a miss (failure-only diagnostic).
      try {
        for (let i = 0; i < 30; i += 1) {
          // `open()` and any screen-CLASS change reset `paneOpen` to the class default (shut for a rows
          // screen), so a card the trigger re-opened mid-storm would hide the key bar; re-open it (gated so
          // an open pane is never toggled shut) before each tap.
          if (await pane.isHidden().catch(() => false)) {
            await phone.locator('#prompt-card .prompt-pane-toggle').click();
            await expect(pane).toBeVisible({ timeout: STEP_TIMEOUT_MS });
          }
          await down.click({ timeout: STEP_TIMEOUT_MS });
        }
      } catch (err) {
        console.log(`[slash-phone] tap-storm key-miss ${JSON.stringify(await stormCardState(phone))}`);
        throw err;
      }

      // Every emitted write must be answered by the outbox (landed, or refused with a code): no silent loss.
      await expect.poll(async () => {
        const { writes, results } = await readCardWriteProbe(phone);
        return results.length >= writes.length;
      }, { timeout: SLASH_PHONE_BUDGET_MS }).toBe(true);

      const { writes, results, all } = await readCardWriteProbe(phone);
      // Every write with the validator the card stamped on it and the outbox's own
      // answer, plus the frames the PHONE received before vs after the storm and what its pane shows.
      console.log(`[slash-phone] storm-writes ${JSON.stringify(writes.map((write) => {
        const result = results.find((row) => row.actionKey === write.actionKey) || {};
        const envelope = all.find((entry) => entry.actionKey === write.actionKey) || {};
        return {
          keys: write.keys.join('+'),
          seen: (String(envelope.body || '').match(/"seen_validator":"([^"]*)"/) || ['', ''])[1],
          ok: result.ok === true,
          error: String(result.error || ''),
        };
      }))}`);
      console.log(`[slash-phone] storm-tails before=${JSON.stringify(tailsBefore)} after=${JSON.stringify(await tailFrameInfo(phone))}`);
      console.log(`[slash-phone] storm-grid before=${JSON.stringify(gridBefore)} after=${JSON.stringify(await phoneGridText(phone))}`);
      const byKey = new Map(writes.map((write) => [write.actionKey, write]));
      const landed = results.filter((row) => row.ok);
      const refused = results.filter((row) => !row.ok);
      const landedDowns = landed.filter((row) => (((byKey.get(row.actionKey) || {}).keys) || [])[0] === 'down').length;
      // Every write is either landed or refused (with a code) — the closed pair.
      for (const row of results) expect(row.ok || row.error).toBeTruthy();
      expect(writes.length).toBeGreaterThan(0);
      expect(results.length).toBe(writes.length);
      const codes = refused.reduce((acc, row) => { acc[row.error] = (acc[row.error] || 0) + 1; return acc; }, {});
      const clientDropped = 30 - writes.length; // a tap the card's own one-in-flight guard coalesced away
      const expectedIndex = Math.min(optionTexts.length - 1, startIndex + landedDowns);
      const expectedModel = optionTexts[expectedIndex];
      // The write/refusal split IS the storm's evidence, so record it before the commit read-back — a
      // commit that never lands still leaves the numbers on disk for the failure report.
      console.log(`[slash-phone] tap-storm taps=30 writes=${writes.length} clientDropped=${clientDropped} landed=${landed.length} refused=${refused.length} codes=${JSON.stringify(codes)} start=${startIndex} landedDowns=${landedDowns} final=${expectedIndex} (${expectedModel}) mod4=${(startIndex + landedDowns) % optionTexts.length}`);
      writeEvidenceFile('tap-storm.json', JSON.stringify({ taps: 30, writes: writes.length, clientDropped, landed: landed.length, refused: refused.length, codes, startIndex, landedDowns, finalIndex: expectedIndex, finalModel: expectedModel, designExpectedIndex: (startIndex + landedDowns) % optionTexts.length, writes, results }, null, 2));

      // Reveal the fixture's final selection through the phone: ⏎ commits the picker and prints its row.
      await waitForCardInputReleased(phone); // the one-in-flight release (see the picker-row note)
      const tailsAfter = await tailFrameInfo(phone);
      const preEnter = await stormCardState(phone);
      const probeBefore = await readCardWriteProbe(phone);
      await phone.locator('#prompt-card .prompt-key[data-screen-key="enter"]').click({ timeout: STEP_TIMEOUT_MS });
      try {
        await expect(grid).toContainText(`Set model to ${expectedModel}`, { timeout: STEP_TIMEOUT_MS });
      } catch (err) {
        // Separate "the ⏎ was never emitted" (a card-side guard) from "emitted and refused"
        // (the server's own code), and say whether ANY frame reached the phone during the storm.
        const after = await readCardWriteProbe(phone);
        const enterWrites = after.writes.filter((write) => write.keys.includes('enter'));
        const enterAll = after.all.filter((entry) => /"enter"/.test(entry.body));
        const enterResults = after.results.filter((row) => enterWrites.some((write) => write.actionKey === row.actionKey));
        console.log(`[slash-phone] storm-miss tails before=${JSON.stringify(tailsBefore)} after=${JSON.stringify(tailsAfter)}`);
        console.log(`[slash-phone] storm-miss writes ${probeBefore.writes.length}->${after.writes.length} enterWrites=${JSON.stringify(enterWrites)}`);
        console.log(`[slash-phone] storm-miss enterEnvelopes=${JSON.stringify(enterAll)}`);
        console.log(`[slash-phone] storm-miss enterResults=${JSON.stringify(enterResults)}`);
        console.log(`[slash-phone] storm-miss results=${JSON.stringify(after.results)}`);
        console.log(`[slash-phone] storm-miss preEnter=${JSON.stringify(preEnter)}`);
        console.log(`[slash-phone] storm-miss state ${JSON.stringify(await stormCardState(phone))}`);
        throw err;
      }
    } finally {
      if (phone) await phone.context().close().catch(() => { /* expected: context may already be gone */ });
      server.stop();
    }
  });
});

/**
 * Put a FRESH `/model` picker on the card through the phone's own UI only. The card covers the detail
 * composer while it is up, so hide it first through its own `‹ Back` (which sends no key), then type
 * `/model` into the DETAIL composer -- the desktop-driven trigger opens the card again by itself on the first
 * frame that carries the picker screen. Both barriers are the frame the fixture painted.
 */
async function openPickerThroughPhone(phone) {
  const card = phone.locator('#prompt-card');
  if (await card.isVisible().catch(() => false)) await hidePhoneCard(phone); // expected: may already be hidden
  await expect(card).toBeHidden({ timeout: STEP_TIMEOUT_MS });
  await sendPhoneComposer(phone, '/model');
  await expect(card).toBeVisible({ timeout: STEP_TIMEOUT_MS });
  await expect(phone.locator('#prompt-card .prompt-option')).toHaveCount(4, { timeout: STEP_TIMEOUT_MS });
  await expect(phone.locator('#prompt-card .prompt-option').nth(TAPPED_ROW_INDEX)).toContainText(TAPPED_MODEL);
}

/** Hide the card the way the owner does: its own `‹ Back` control, which sends no key. */
async function hidePhoneCard(phone) {
  await phone.locator('#prompt-card .prompt-back').click();
  await expect(phone.locator('#prompt-card')).toBeHidden({ timeout: STEP_TIMEOUT_MS });
}

/**
 * Put a FRESH `/model` picker on the card through the phone's own UI. A row tap COMMITS the
 * model (the fixture's picker exits) and the fixture resets its picker to MODELS[1] on every send, so
 * each measured tap is the first tap of a clean picker: hide the card (its own `‹ Back`, which sends no
 * key), send `/model` from the DETAIL composer (the desktop-driven trigger opens the card again by itself on the
 * first frame that carries the picker screen), then show the terminal pane so the frame's own text is
 * readable. The probe is re-armed because hiding and re-opening the card builds a FRESH `#prompt-card`
 * root, which detaches the previous observer/listener; `installCardRowTapProbe` is idempotent and keeps
 * the taps collected so far.
 */
async function openModelPickerFromCard(phone) {
  const card = phone.locator('#prompt-card');
  if (await card.isVisible().catch(() => false)) await hidePhoneCard(phone);
  await expect(card).toBeHidden({ timeout: STEP_TIMEOUT_MS });
  await sendPhoneComposer(phone, '/model');
  await expect(card).toBeVisible({ timeout: STEP_TIMEOUT_MS });
  const pane = phone.locator('#prompt-card .prompt-terminal');
  if (await pane.isHidden().catch(() => false)) await phone.locator('#prompt-card .prompt-pane-toggle').click();
  await expect(pane).toBeVisible({ timeout: STEP_TIMEOUT_MS });
  await expect(phone.locator('#prompt-card .screen-grid')).toContainText('Select model:');
  await expect(phone.locator('#prompt-card .prompt-option').nth(TAPPED_ROW_INDEX)).toContainText(TAPPED_MODEL);
  await installCardRowTapProbe(phone);
}

/** Re-open the phone's detail view for `sessionId` after a reload, through the page's own test seam. */
async function reloadPhoneDetail(phone, sessionId) {
  await phone.reload({ waitUntil: 'domcontentloaded' });
  await phone.waitForFunction(() => !!window.__CTM_MOBILE_TEST__, null, { timeout: STEP_TIMEOUT_MS });
  await phone.waitForFunction(() => window.__CTM_MOBILE_TEST__.privateStateSnapshot().ready === true, null, { timeout: STEP_TIMEOUT_MS });
  await phone.evaluate((id) => window.__CTM_MOBILE_TEST__.openDetail(id), sessionId);
  await phone.waitForFunction(() => document.getElementById('detail-view')?.classList.contains('active') === true, null, { timeout: STEP_TIMEOUT_MS });
}

/** The card's own sent log (`public/m/prompt-card.js` `state.sent`) for the screen envelopes, already
 *  stamped with `after_input_seq` -- the phone's WRITE side, not a mock. */
async function cardScreenSends(page) {
  return page.evaluate(() => {
    const state = window.CTMPromptCard && typeof window.CTMPromptCard.__state === 'function' ? window.CTMPromptCard.__state() : null;
    const sent = state && Array.isArray(state.sent) ? state.sent : [];
    return sent
      .filter((entry) => String(entry.envelope || '').indexOf('session.screen_') === 0)
      .map((entry) => {
        const body = (entry && entry.body) || {};
        const hasAck = Object.prototype.hasOwnProperty.call(body, 'after_input_seq');
        return {
          envelope: String(entry.envelope || ''),
          keys: Array.isArray(body.keys) ? body.keys.map(String) : null,
          hasAck,
          afterInputSeq: hasAck ? body.after_input_seq : null,
          actionKey: String((entry.opts && entry.opts.actionKey) || ''),
        };
      });
  });
}

/** The index of the card option list's `selected` row (the option detector's `selectedRow`). */
async function selectedOptionIndex(phone) {
  return phone.evaluate(() => Array.from(document.querySelectorAll('#prompt-card .prompt-option')).findIndex((node) => node.classList.contains('selected')));
}

/** The most `text` occurrences seen in any one tail frame -- the tail text IS the whole screen, so a
 *  second commit line shows up as a second occurrence. */
function countTailTextOccurrences(phone, text) {
  const state = phone.__ctmSlashPhone;
  if (!state) return 0;
  return state.tailFrames.reduce((max, frame) => Math.max(max, String(frame.text || '').split(text).length - 1), 0);
}

/** How many `session.screen_keys` answers the harness has recorded so far -- the `from` cursor for
 *  {@link waitForRemoteOutcome} so the tap test reads THIS tap's write/refusal, never an earlier one. */
function screenKeyOutcomeCount(phone) {
  const state = phone.__ctmSlashPhone;
  if (!state) return 0;
  return state.remoteResults.filter((entry) => entry.requestType === 'session.screen_keys' && remoteOutcomeOf(entry.payload)).length;
}

/** Meta storm: the card/pane/key geometry at a key-click miss — is the CARD hidden, the PANE shut,
 *  or the key zero-sized? Read live so a failure names the real culprit instead of just "not visible". */
async function stormCardState(phone) {
  return phone.evaluate(() => {
    const box = (node) => {
      if (!node) return null;
      const r = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      return { w: Math.round(r.width), h: Math.round(r.height), hidden: !!node.hidden, display: style.display, visibility: style.visibility };
    };
    const card = document.getElementById('prompt-card');
    const state = window.CTMPromptCard && typeof window.CTMPromptCard.__state === 'function' ? window.CTMPromptCard.__state() : null;
    return {
      card: box(card),
      cardOpen: state ? state.open : null,
      closeState: state ? state.closeState : null,
      paneOpen: state ? state.paneOpen : null,
      screenClass: state ? state.screenClass : null,
      pane: box(card && card.querySelector('.prompt-terminal')),
      keybar: box(card && card.querySelector('.prompt-keybar')),
      downKey: box(card && card.querySelector('.prompt-key[data-screen-key="down"]')),
      paneToggleText: card && card.querySelector('.prompt-pane-toggle') ? String(card.querySelector('.prompt-pane-toggle').textContent || '') : null,
      // Storm diagnosis: the guard fields that decide whether a key is even EMITTED
      // (`guardsReady()` = screen + relay, then `inFlightBlocked()`), plus the validator the card will stamp
      // on the next write and the code of the last refusal it was told about.
      screen: state ? !!state.screen : null,
      relayState: state ? String(state.relayState == null ? '' : state.relayState) : null,
      pendingInput: state ? state.pendingInput : null,
      lastInputSeq: state ? state.lastInputSeq : null,
      frameSeq: state ? state.frameSeq : null,
      refusalCode: state ? state.refusalCode : null,
      baselineValidator: state ? String(state.baselineValidator == null ? '' : state.baselineValidator) : null,
      taps: state ? state.taps : null,
    };
  });
}

/** Storm diagnosis: how many terminal-tail frames the PHONE has received, how many DISTINCT texts
 *  they carry, and their seqs — the observable that says whether a menu repaint reached the phone at all.
 *  `tailFrames` lives on the Playwright page object the helper built (Node side), NOT on `window`. */
async function tailFrameInfo(phone) {
  const frames = (phone.__ctmSlashPhone && phone.__ctmSlashPhone.tailFrames) || [];
  const texts = frames.map((frame) => String(frame.text || ''));
  return { count: frames.length, distinct: new Set(texts).size, seqs: frames.slice(-12).map((frame) => frame.seq) };
}

/** Storm diagnosis: what the phone's own pane currently shows (its `innerText`), so a stale phone
 *  view is told apart from a stale server screen. */
async function phoneGridText(phone) {
  return phone.locator('#prompt-card .screen-grid').innerText().then((value) => value.replace(/\s+/g, ' ').trim().slice(-220), () => null);
}

/**
 * The card's own one-in-flight screen-input guard (`public/m/prompt-card.js` `inFlightBlocked` ->
 * `PhonePrompt.inputReleased`) releases the NEXT key when a frame newer than the send arrives OR
 * `PHONE_PROMPT_IN_FRAME_SETTLE_MS` (700 ms) elapses. The fixture's picker repaints only SGR
 * attributes, which CTM never turns into a tail frame, so the release here is the 700 ms one -- the
 * designed fallback, waited on as state (`pendingInput.sentAt`), never as a sleep.
 */
async function waitForCardInputReleased(page) {
  await waitFor(() => page.evaluate(() => {
    const state = window.CTMPromptCard && typeof window.CTMPromptCard.__state === 'function' ? window.CTMPromptCard.__state() : null;
    if (!state || !state.pendingInput) return true;
    const sentAt = Number(state.pendingInput.sentAt || 0);
    return sentAt > 0 && Date.now() - sentAt >= 750;
  }), { timeoutMs: STEP_TIMEOUT_MS, label: 'the card\'s one-in-flight screen-input guard to release' });
}

/** Tap MODELS[2], wait for the SERVER's own answer (`from` skips earlier matching answers), and assert
 *  it was WRITTEN. Returns the seq the server minted; the card adopts the same value from the result. */
async function tapRowAndExpectWritten(phone, { from = 0 } = {}) {
  await waitForCardInputReleased(phone);
  await tapCardOptionRow(phone, TAPPED_ROW_INDEX);
  const outcome = await waitForRemoteOutcome(phone, 'session.screen_keys', { from });
  expect(outcome.ok, `the row tap must be WRITTEN, not refused: ${JSON.stringify(outcome)}`).toBe(true);
  const seq = Number(outcome.input_seq);
  expect(Number.isInteger(seq) && seq >= 1, `the write carries its own input_seq: ${JSON.stringify(outcome)}`).toBe(true);
  // The card reads the same value off the result; wait for it so no read can race the handler.
  await waitFor(() => phone.evaluate((want) => window.CTMPromptCard.__state().lastInputSeq === want, seq),
    { timeoutMs: STEP_TIMEOUT_MS, label: `the card to remember input_seq ${seq}` });
  return seq;
}

/**
 * Tap MODELS[2] up to `tries` times, stopping as soon as a tap is WRITTEN and the fixture prints a NEW
 * commit line. Returns every server answer seen, in order, so the caller can assert on the
 * refusal/write split. Nothing here retries automatically: each iteration is one deliberate tap.
 *
 * `from` is computed from the answers already on the page (`__ctmSlashPhone.remoteResults` SURVIVES a
 * reload -- it is the harness's own recorder), so the first answer read here is this walk's own first
 * tap, never the pre-reload one.
 */
async function tapRowUntilNewCommit(phone, { tries = 2, timeoutMs = 25_000 } = {}) {
  const baseline = countTailTextOccurrences(phone, COMMIT_LINE);
  const seen = phone.__ctmSlashPhone.remoteResults
    .filter((entry) => entry.requestType === 'session.screen_keys' && remoteOutcomeOf(entry.payload)).length;
  const outcomes = [];
  for (let attempt = 0; attempt < tries; attempt += 1) {
    await waitForCardInputReleased(phone);
    await tapCardOptionRow(phone, TAPPED_ROW_INDEX);
    const outcome = await waitForRemoteOutcome(phone, 'session.screen_keys', { from: seen + outcomes.length });
    outcomes.push(outcome);
    if (outcome.ok === true) {
      await waitFor(() => countTailTextOccurrences(phone, COMMIT_LINE) > baseline,
        { timeoutMs, label: 'a new commit line after the written tap' });
      return outcomes;
    }
  }
  return outcomes;
}

// @ts-check
// One phone-width spec against a real dev pair whose PATH `claude` is
// tests/fixtures/slash-command-agent/claude.
//
// What it proves: a live session running the fixture reaches the phone as a `terminal-tail` stream
// (`? for shortcuts`), a `/status` typed in the phone composer reaches the PTY (the fixture's panel,
// `Esc to close`, comes back as a tail frame), an Esc sent from the phone's own send menu reaches the
// same PTY (the fixture's `Status dialog dismissed` line comes back), and the session is STILL the
// same live process across that round trip -- no `restarting { exitCode: 0 }` and no
// `restoreDeferred`, i.e. none of the "crashed (exit 0) -- auto-restarting" behaviour seen
// earlier. Every step waits on the state it needs; nothing is timed.
//
// Deliberately NOT driven here: /login. The fixture renders a faithful "Select login method:" picker,
// and a sandbox-guarded instance (this lane included -- dev-server.js's _renderEnv wraps the child env
// in packages/shared/sandbox-cli-env.js buildSandboxCliEnv) has lib/login-tripwire.js SIGKILL any session that
// prints it. That is a guard doing its job, not a fixture bug; the fixture README records the evidence
// and its walk runs with the documented CTM_SANDBOX_CLI_GUARD=0 negative control.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const { waitFor } = require('../../../../../tools/wait-for');
// `createSession` is imported directly (not through startSlashAgentDevServer) for the geometry-borrow test, which
// needs the fixture session created at a WIDER-than-phone column count (160) — `createSession` forwards
// `opts.cols`, the dev-server helper does not.
const { openCTM, installRenderIsolation, sendInput, waitForTerminalOutput, createSession, getTerminalDimensions } = require('../helpers/terminal-helpers');
const devServer = require('../helpers/dev-server');
const {
  READY_MARKER,
  STEP_TIMEOUT_MS,
  startSlashAgentDevServer,
  openPhone,
  sendPhoneComposer,
  sendPhoneEscape,
  waitForPhoneTailText,
  desktopSessionState,
  phoneSessionLiveness,
  phoneCardState,
  phoneBannerVisible,
  tapBannerOpen,
  phoneSubscribeScreens,
  tapSendMenuItem,
  waitForRemoteOutcome,
  phoneCardBody,
  phoneTailContains,
  saveEvidenceShot,
  phoneRelay,
} = require('../helpers/slash-agent-phone');

// The render isolation is registered FIRST and exactly once (tools/render-spec-lint.js), before
// any test.describe/hook. That puts the pair's boot on dev-server.js's default `claude` fixture, so
// startSlashAgentDevServer() pays exactly one restart to publish tests/fixtures/slash-command-agent
// as `claude` and then verifies the published bytes itself.
installRenderIsolation(test);

// A hang guard, not a verdict: the test waits on frames and may pay one harness restart
// (restartServerBudgetMs()) plus a boot before its first assertion.
const SLASH_PHONE_BUDGET_MS = devServer.restartServerBudgetMs() + 120_000;

test.describe('slash-command fixture / phone', () => {
  test('fixture session reaches the phone', async ({ page, browser }) => {
    test.setTimeout(SLASH_PHONE_BUDGET_MS);
    const server = await startSlashAgentDevServer(test.info(), { page });
    let phone = null;
    try {
      await openCTM(page);
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-slash-phone-'));
      const sessionId = await server.createSession({ cwd });

      phone = await openPhone(browser, server.url, sessionId);
      // 1. the live composer reached the phone through the server's own tail frames
      const ready = await waitForPhoneTailText(phone, READY_MARKER);
      expect(ready.text).toContain(READY_MARKER);

      // 2. a slash command typed on the phone reaches the PTY and its screen comes back
      await sendPhoneComposer(phone, '/status');
      const panel = await waitForPhoneTailText(phone, 'Esc to close');
      expect(panel.text).toContain('Status');
      expect(panel.at).toBeGreaterThanOrEqual(ready.at);

      // 2b. The panel above arrived as a frame, so the card has ALREADY auto-opened over
      //     the detail view -- it is a fixed full-viewport sheet (`#prompt-card` in public/m/app.css is
      //     `position: fixed; inset: 0; z-index: 60`), so the phone's own send menu now sits UNDER it
      //     and a tap there would be intercepted forever. The owner leaves the card in one tap through
      //     its own `‹ Back` control, which sends no key; hiding hands the detail tail back to the
      //     app, so the frames step 3 waits on keep arriving.
      await hidePhoneCard(phone);

      // 3. Esc from the phone's send menu reaches the same PTY: the fixture dismisses its panel and
      //    that dismissal comes back as a tail frame. This is the causal barrier the liveness
      //    assertions below ride on -- the byte had to survive the whole phone -> server -> PTY
      //    round trip, so a session that had died and been restarted could not produce it.
      await sendPhoneEscape(phone);
      const dismissed = await waitForPhoneTailText(phone, 'Status dialog dismissed');
      expect(dismissed.at).toBeGreaterThanOrEqual(panel.at);

      // 4. still the same live session: no `restarting { exitCode: 0 }` frame ever arrived, and two
      //    independent readings agree -- the desktop client's own session record (fed by the server's
      //    `exit`/`restarting` frames) and the server's live liveness card, read with the route's
      //    own cache bypass (`phoneSessionLiveness`). `found`/`status` are asserted so a
      //    failure names the shape it saw (no row vs. a row with the wrong verdict) instead of
      //    printing only `{ok:false}`.
      expect(phone.__ctmSlashPhone.restarts).toEqual([]);
      expect(await desktopSessionState(page, sessionId)).toMatchObject({
        gone: false, exited: false, restoreDeferred: false,
      });
      const liveness = await phoneSessionLiveness(phone, sessionId);
      expect(liveness, `liveness read: ${JSON.stringify(liveness)}`).toMatchObject({
        ok: true, found: true, status: 200, terminalLive: true, restoreDeferred: false,
      });
    } finally {
      // Manually created contexts are not owned by the runner's fixtures; close it here so the
      // worker's browser does not accumulate one per run.
      if (phone) await phone.context().close().catch(() => { /* expected: context may already be gone */ });
      server.stop();
    }
  });

  // The ONE prompt card at 390x844. It is opened MANUALLY -- the automatic triggers are tested
  // below -- and every answer it draws leaves through the phone's own persisted outbox, so the fixture's own response is
  // the proof the byte survived the whole phone -> server -> PTY round trip. The screen frames the
  // card reads only exist because opening it opts the socket into `screen:true`.
  test('the prompt card draws the live screen and Close settles it', async ({ page, browser }) => {
    test.setTimeout(SLASH_PHONE_BUDGET_MS);
    const server = await startSlashAgentDevServer(test.info(), { page });
    let phone = null;
    try {
      await openCTM(page);
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-slash-card-'));
      const sessionId = await server.createSession({ cwd });
      phone = await openPhone(browser, server.url, sessionId);
      await waitForPhoneTailText(phone, READY_MARKER);

      // Count every envelope the card hands the phone's outbox, so "exactly one Esc" is
      // counted, not inferred. configure() MERGES deps, so the app's own enqueue is wrapped, never
      // replaced -- the pause/settle/refuse behaviour under test is the product's.
      await phone.evaluate(() => {
        const card = window.CTMPromptCard;
        const original = card.__state().deps.enqueue;
        window.__ctmCardSends = [];
        card.configure({
          deps: {
            enqueue: (type, body, opts) => {
              window.__ctmCardSends.push({ type, body, opts });
              return original(type, body, opts);
            },
          },
        });
      });

      // Opening the card is the phone's own opt-in to styled screens on this session.
      // The foot -- and with it the text row --
      // is shown only for the pane-body classes (`screen`/`prompt`/`unknown`) or while the phone is still
      // waiting for the frame its own slash send produced. A card opened on the fixture's `ready` composer
      // therefore has NO text row, so this opens the card as the slash send this test is about: a
      // pending send keeps the foot (and its text row) up until the panel lands.
      await phone.evaluate((id) => window.CTMPromptCard.open(id, { reason: 'slash-send', command: '/status' }), sessionId);
      await expect(phone.locator('#prompt-card')).toBeVisible();

      // The ONE Close control is on screen, inside the 390x844 viewport, with nothing scrolled.
      const viewport = phone.viewportSize();
      const closeBox = await phone.locator('#prompt-card .prompt-close').boundingBox();
      expect(closeBox).not.toBeNull();
      expect(closeBox.y).toBeGreaterThanOrEqual(0);
      expect(closeBox.y + closeBox.height).toBeLessThanOrEqual(viewport.height);
      expect(await phone.evaluate(() => document.scrollingElement?.scrollTop || 0)).toBe(0);

      // A `/status` typed in the card's own text row reaches the PTY, and the panel is drawn
      // INSIDE the card's terminal pane (not as raw text).
      await phone.locator('#prompt-card .prompt-pane-toggle').click();
      const grid = phone.locator('#prompt-card .screen-grid');
      await sendCardText(phone, '/status');
      await expect(grid).toContainText('Status');
      await expect(grid).toContainText('Version:');

      // Close sends exactly ONE Esc through the guarded screen-key path and settles
      // "closed" -- the fixture's dismissal comes back and no second Esc is ever queued. A Close
      // that settles `closed` ALSO hides the card, because the prompt is
      // gone; the pane's own last frame above/below is the proof the tail kept flowing to the hide.
      await phone.locator('#prompt-card .prompt-close').click();
      await phone.waitForFunction(
        () => window.CTMPromptCard.__state().closeState === 'closed',
        null,
        { timeout: SLASH_PHONE_BUDGET_MS },
      );
      const sends = await phone.evaluate(() => window.__ctmCardSends);
      const escSends = sends.filter((send) => send.type === 'session.screen_keys'
        && Array.isArray(send.body.keys) && send.body.keys.length === 1 && send.body.keys[0] === 'esc');
      expect(escSends.length).toBe(1);
      await expect(grid).toContainText('Status dialog dismissed');
      await expect(grid).not.toContainText('Esc to close');
      // The settled `closed` Close hid the sheet (the Close path sends no hide of its own otherwise).
      await expect(phone.locator('#prompt-card')).toBeHidden();

      // `/model` draws its option rows inside the pane, every detected row carrying
      // `screen-option` -- the hint the phone renders; nothing is auto-answered. The card is hidden
      // now, so reopen it the owner's way (`window.CTMPromptCard.open`, the same call "Show terminal"
      // makes).
      await phone.evaluate((id) => window.CTMPromptCard.open(id, { reason: 'slash-send', command: '/model' }), sessionId);
      await expect(phone.locator('#prompt-card')).toBeVisible();
      // `open()` clears the pane OVERRIDE (`state.paneOpen = null`) and the pane then follows
      // the screen class again (`bodyMode`/`isPaneOpen`) — the fixture's
      // `ready` composer has no pane, so tap the pane toggle the owner's way. The TEXT ROW needs no such
      // tap any more: it rides the foot, which stays up while this send's frame is pending.
      await phone.locator('#prompt-card .prompt-pane-toggle').click();
      await expect(phone.locator('#prompt-card .prompt-text-input')).toBeVisible();
      await sendCardText(phone, '/model');
      await expect(grid).toContainText('Select model:');
      const optionRows = phone.locator('#prompt-card .screen-grid .screen-row.screen-option');
      await expect(optionRows.first()).toContainText('claude-fake-');
      expect(await optionRows.count()).toBeGreaterThanOrEqual(3);
    } finally {
      if (phone) await phone.context().close().catch(() => { /* expected: context may already be gone */ });
      server.stop();
    }
  });

  // The card opens BY ITSELF for a slash command sent from the phone, on the first frame that carries
  // the screen verdict -- and only for a slash command. The phone opts into styled
  // screens ONLY while the slash window is armed (prompt-card-triggers.js::wantsScreen ORed into both
  // subscribe senders), so a plain detail view costs no headless screen read.
  test('a phone slash send opens the card once; a plain send never does', async ({ page, browser }) => {
    test.setTimeout(SLASH_PHONE_BUDGET_MS);
    const server = await startSlashAgentDevServer(test.info(), { page });
    let phone = null;
    try {
      await openCTM(page);
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-slash-auto-'));
      const sessionId = await server.createSession({ cwd });
      phone = await openPhone(browser, server.url, sessionId);
      await waitForPhoneTailText(phone, READY_MARKER);

      // With no slash window armed, the phone's own detail subscribe carries NO
      // `screen: true` -- so the server does no headless screen read and the frames are byte-identical
      // to the ones sent before auto-open existed. Arming the window (the `/status` below) is what flips it on.
      expect(await phoneSubscribeScreens(phone, sessionId)).toContain(false);

      // Count every open() the TRIGGER performs (its own `openCard` dep), so "one open per send"
      // is counted, not inferred. configure() MERGES deps, so the app's own deps survive.
      await phone.evaluate(() => {
        window.__ctmCardOpens = [];
        window.CTMPromptCardTriggers.configure({
          deps: {
            openCard: (id, opts) => {
              window.__ctmCardOpens.push({ id: String(id), reason: String((opts && opts.reason) || '') });
              window.CTMPromptCard.open(id, opts);
            },
          },
        });
      });

      // A plain-text send never opens the card, however many frames arrive.
      await sendPhoneComposer(phone, 'hello from the phone');
      await waitForPhoneTailText(phone, 'hello from the phone');
      await expectCardStaysClosed(phone);

      // `/status` opens the card on the frame that carries the fixture's panel.
      await sendPhoneComposer(phone, '/status');
      await expect(phone.locator('#prompt-card')).toBeVisible({ timeout: SLASH_PHONE_BUDGET_MS });
      // Arming the window re-subscribed the detail tail WITH `screen: true` (the
      // trigger's own path), which is what made the auto-open frame carry the screen verdict.
      expect(await phoneSubscribeScreens(phone, sessionId)).toContain(true);
      await expect(phone.locator('#prompt-card .screen-grid')).toContainText('Esc to close');
      expect(await phoneCardState(phone)).toMatchObject({ open: true, sessionId });
      expect(await phoneOpenReasons(phone)).toEqual(['slash-send']);

      // The owner's own one-tap Close (one Esc, then the settle read from the next
      // frames) settles "closed" and HIDES the card with it. No trigger ever
      // closes it, so this hide is the card's own path, not a trigger's. Frames
      // keep arriving inside the same 120 s window, and none of them re-opens it.
      await phone.locator('#prompt-card .prompt-close').click();
      await phone.waitForFunction(
        () => window.CTMPromptCard.__state().closeState === 'closed',
        null,
        { timeout: SLASH_PHONE_BUDGET_MS },
      );
      await waitForPhoneTailText(phone, 'Status dialog dismissed');
      await expect(phone.locator('#prompt-card')).toBeHidden(); // the settled Close hid it
      // The phone's detail tail survived the hide (the card handed it back to the app), so
      // this plain send's own frame comes back -- and it is what `expectCardStaysClosed` rides on. A
      // hide that had killed the tail would make that assertion vacuous, which is exactly what the old
      // `hidePhoneCard` re-open workaround was papering over.
      await sendPhoneComposer(phone, 'still closed');
      await waitForPhoneTailText(phone, 'still closed');
      await expectCardStaysClosed(phone);
      expect(await phoneOpenReasons(phone)).toEqual(['slash-send']);

      // "Show terminal" in the send menu opens the card for the active session, on demand.
      await tapSendMenuItem(phone, 'send-show-terminal-option');
      await expect(phone.locator('#prompt-card')).toBeVisible();
      expect(await phoneCardState(phone)).toMatchObject({ open: true, sessionId, reason: 'manual' });
      expect(await phoneOpenReasons(phone)).toEqual(['slash-send', 'manual']);
    } finally {
      if (phone) await phone.context().close().catch(() => { /* expected: context may already be gone */ });
      server.stop();
    }
  });

  // A screen the phone did NOT trigger shows the slim banner and never
  // auto-opens; its Open action is the phone's own door to the card.
  test('a desktop-driven screen is a banner, and its Open action opens the card', async ({ page, browser }) => {
    test.setTimeout(SLASH_PHONE_BUDGET_MS);
    const server = await startSlashAgentDevServer(test.info(), { page });
    let phone = null;
    try {
      await openCTM(page);
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-slash-banner-'));
      const sessionId = await server.createSession({ cwd });
      phone = await openPhone(browser, server.url, sessionId);
      await waitForPhoneTailText(phone, READY_MARKER);

      // The screen is opened from the DESKTOP side (the session the phone is watching is the active
      // tab), so no phone send is in its window.
      await sendInput(page, '/model\r');
      await waitForTerminalOutput(page, 'Select model:', { sessionId });

      // The banner appears and the card does NOT auto-open.
      await expect.poll(() => phoneBannerVisible(phone), { timeout: SLASH_PHONE_BUDGET_MS }).toBe(true);
      await expectCardStaysClosed(phone);
      // The banner rides the PLAIN frame's top-level `interactive` bit. The phone
      // never opted into `screen` for this session, so no headless screen read happened for it and the
      // wire stayed inside the phone budget -- asserted, not assumed.
      expect(await phoneSubscribeScreens(phone, sessionId)).not.toContain(true);

      // Tapping Open shows the picker inside the card.
      await tapBannerOpen(phone);
      await expect(phone.locator('#prompt-card')).toBeVisible();
      await expect(phone.locator('#prompt-card .screen-grid')).toContainText('Select model:');
      expect(await phoneBannerVisible(phone)).toBe(false);
    } finally {
      if (phone) await phone.context().close().catch(() => { /* expected: context may already be gone */ });
      server.stop();
    }
  });

  // A slash send whose command draws NO interactive screen (a project-local skill, or the fixture's plain-line path: `/say-ok` prints one
  // "Unknown slash command" line and returns straight to its idle composer) still auto-opens the card
  // (the slash-send auto-open) -- but with no interactive frame the card has nothing to draw and used to sit on
  // "Sent /say-ok. Waiting for the terminal…" for ever (prompt-card.js's close gate needs a
  // non-`ready` class to come back FROM, and a plain-line send never leaves `ready`). The fix: once the
  // send SETTLES with no interactive screen (PHONE_PROMPT_CLOSE_SETTLE_MS, the Close path's own settle
  // constant) the auto-opened card closes itself. The tests above and below keep a real panel
  // (/status, /model) auto-opening and staying open, so this is a screen-less-only reflex, never a
  // blanket timer over every card.
  test('a plain-line slash command leaves no open card within the settle bound', async ({ page, browser }) => {
    test.setTimeout(SLASH_PHONE_BUDGET_MS);
    const server = await startSlashAgentDevServer(test.info(), { page });
    let phone = null;
    try {
      await openCTM(page);
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-slash-idle-'));
      const sessionId = await server.createSession({ cwd });
      phone = await openPhone(browser, server.url, sessionId);
      await waitForPhoneTailText(phone, READY_MARKER);

      // The fix's bound is the model's OWN settle constant, read from the page -- never re-typed here.
      const settleMs = await phone.evaluate(
        () => Number(window.CTMPhonePrompt && window.CTMPhonePrompt.PHONE_PROMPT_CLOSE_SETTLE_MS) || 3000,
      );
      // ...plus a little frame slack, so a loaded host is not a false failure. The close itself is the
      // signal; nothing here sleeps.
      const idleExitBoundMs = settleMs + 5_000;

      // Count the TRIGGER's own opens, so "the slash send still auto-opened exactly once" is counted, not read
      // off the DOM. configure() MERGES deps, so the app's own deps survive.
      await phone.evaluate(() => {
        window.__ctmCardOpens = [];
        window.CTMPromptCardTriggers.configure({
          deps: {
            openCard: (id, opts) => {
              window.__ctmCardOpens.push({ id: String(id), reason: String((opts && opts.reason) || '') });
              window.CTMPromptCard.open(id, opts);
            },
          },
        });
      });

      await phone.evaluate(() => {
        window.__ctmWsSent = [];
        const orig = WebSocket.prototype.send;
        WebSocket.prototype.send = function (data) {
          try { const m = JSON.parse(String(data)); if (m && m.type) window.__ctmWsSent.push({ t: String(m.type), sid: String(m.sessionId || ''), screen: m.screen === true, at: Date.now() }); } catch { /* expected: non-JSON frame */ }
          return orig.apply(this, arguments);
        };
      });

      // A slash command the fixture answers with ONE plain line and a return to its idle composer --
      // the "draws no interactive screen" case the owner hit. The fixture's own line is the causal
      // barrier: the byte survived phone -> server -> PTY and came back as a tail frame.
      // The wall-clock mark is taken BEFORE the send, so the send's own opt-in frames (all ~3 s earlier,
      // at the send) cannot satisfy the post-close assertion below, on any host speed.
      const sendAtWall = Date.now();
      await sendPhoneComposer(phone, '/say-ok');
      await waitForPhoneTailText(phone, 'Unknown slash command: /say-ok');

      // The auto-open still fires: the send auto-opened the card ONCE (the owner's report BEGINS with the card
      // being up). That auto-open is the reason a blank card was possible at all.
      expect(await phoneOpenReasons(phone)).toEqual(['slash-send']);
      expect(await phoneCardState(phone)).toMatchObject({ sessionId });

      // The fix: the card closes itself once the send settles, so it never sits blank on "Waiting…".
      // PRE-FIX this is the assertion that fails (the card stays visible for ever).
      await expect(phone.locator('#prompt-card')).toBeHidden({ timeout: idleExitBoundMs });
      expect(await phoneCardState(phone)).toMatchObject({ open: false });

      // The reflex close must NOT drop the styled-screen opt-in. The card's own
      // `hideCard` re-subscribes through the app (`onCardHide` -> `subscribeActiveStream` /
      // `resubscribeTerminalTail`, app.js:574/5370/12786), and that gate is
      // `CTMPromptCard.wantsScreen(id) || CTMPromptCardTriggers.wantsScreen(id)`. With the trigger's
      // verdict still true (an earlier version left it false) the phone's next `subscribe-terminal-tail` for this
      // session carries `screen: true` -- so the late panel it is waiting for can still be drawn. The
      // close can only happen at `sendAtWall + settleMs` (the page's own constant, never re-typed), so
      // anchoring half a second before that keeps every send-time opt-in frame out of the window.
      await expect.poll(
        () => phone.evaluate(({ since, sid }) => (window.__ctmWsSent || [])
          .some((m) => m.t === 'subscribe-terminal-tail' && m.sid === sid && m.screen === true && m.at >= since), { since: sendAtWall + settleMs - 500, sid: sessionId }),
        { message: 'the post-close resubscribe must carry screen: true' },
      ).toBe(true);
      // ...and the in-page verdict the app's own opt-in gate reads is the same source of truth.
      expect(await phone.evaluate((id) => window.CTMPromptCardTriggers.wantsScreen(id), sessionId)).toBe(true);

      // The reflex does not re-open or leak: the one-open window is spent (`lastAutoOpenedFor`)
      // and the settle timer is gone, so a later plain frame for the same session draws no card.
      await sendPhoneComposer(phone, 'still nothing to show');
      await waitForPhoneTailText(phone, '● echo: still nothing to show');
      await expectCardStaysClosed(phone);
      expect(await phoneOpenReasons(phone)).toEqual(['slash-send']);
    } finally {
      if (phone) await phone.context().close().catch(() => { /* expected: context may already be gone */ });
      server.stop();
    }
  });

  // The owner's working-turn screen, FIXED.
  // A turn is running (the fixture's own `work <seconds>` input paints the working-turn screen: an in-flight
  // line, the composer, and an `esc to interrupt` footer), and three things must hold (each failed
  // before this fix):
  //   1. no banner while the agent works;
  //   2. Open shows a DEFINED, VISIBLE body (never an empty card);
  //   3. Close on a WORKING frame hides the card AT ONCE and writes 0 bytes. A `working`
  //      frame is no prompt, so the phone sends NOTHING — asserted against the CARD's own outbox egress
  //      (zero `session.screen_keys` envelopes) and the PTY (the turn is NOT interrupted), not the DOM alone.
  test('a working turn raises no banner; Open is a defined body; Close hides the card AT ONCE and writes 0 bytes', async ({ page, browser }) => {
    test.setTimeout(SLASH_PHONE_BUDGET_MS);
    const server = await startSlashAgentDevServer(test.info(), { page });
    let phone = null;
    try {
      await openCTM(page);
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-slash-working-'));
      const sessionId = await server.createSession({ cwd });
      phone = await openPhone(browser, server.url, sessionId);
      await waitForPhoneTailText(phone, READY_MARKER);

      // The fixture-only input starts a long in-flight turn; its footer is the causal barrier (the
      // `work` verb exists only on the fixture, and only a real turn paints `esc to interrupt`).
      await sendPhoneComposer(phone, 'work 120');
      const working = await waitForPhoneTailText(phone, 'esc to interrupt');
      expect(working.text).toContain('esc to interrupt');

      // A working turn is NOT an interactive screen — no banner, however many toggle
      // frames arrive. The frame carries no top-level `interactive` key (active:false), and the phone
      // reads absence as "not interactive", so the banner never shows.
      await expect.poll(() => phoneBannerVisible(phone), { timeout: SLASH_PHONE_BUDGET_MS }).toBe(false);

      // The card body is never blank. Open the owner's way; the working sentence
      // must be VISIBLE and non-empty, and the terminal pane is on screen by default.
      await phone.evaluate((id) => window.CTMPromptCard.open(id, { reason: 'manual' }), sessionId);
      await expect(phone.locator('#prompt-card')).toBeVisible();
      // The card becomes visible BEFORE its first screen frame lands — `bodyMode()` is
      // 'reading' until `state.screen` exists (`prompt-card.js`) — so reading the body the
      // instant the card appears races the frame. WAIT for the body to settle on the working sentence.
      await expect.poll(async () => (await phoneCardBody(phone)).stateText, { timeout: SLASH_PHONE_BUDGET_MS })
        .toBe('The agent is working. Nothing to answer.');
      const body = await phoneCardBody(phone);
      expect(body.stateTextVisible).toBe(true);
      expect(body.paneVisible).toBe(true);
      expect(body.gridVisible).toBe(true);
      expect(body.gridText.length).toBeGreaterThan(0);
      await saveEvidenceShot(phone, 'after-working-open.png');

      // Close on a WORKING frame hides the card AT ONCE and writes 0 bytes. Count
      // every envelope the CARD hands the phone's outbox (the same wrapper as the prompt-card test above), so "nothing was sent" is
      // counted at the card's own egress, not inferred from a server answer that now never comes.
      await phone.evaluate(() => {
        const card = window.CTMPromptCard;
        const original = card.__state().deps.enqueue;
        window.__ctmCardSends = [];
        card.configure({
          deps: {
            enqueue: (type, body, opts) => {
              window.__ctmCardSends.push({ type, body, opts });
              return original(type, body, opts);
            },
          },
        });
      });
      await phone.locator('#prompt-card .prompt-close').click();
      // A `working` frame is not a prompt: the sheet hides ON THE TAP ITSELF, synchronously — there is no
      // server round trip to wait on.
      await expect(phone.locator('#prompt-card')).toBeHidden();
      // The card's own settle state agrees: a Close on a working turn is `closed`, never a refusal.
      // (The composer's sentence is asserted by the unit tests — phone-prompt.test.js and
      // phone-prompt-idle-exit.test.js — because the composer-status line is shared with the
      // send-outcome block, which this spec deliberately leaves alone.)
      expect(await phoneCardState(phone)).toMatchObject({ open: false, closeState: 'closed' });
      const sends = await phone.evaluate(() => window.__ctmCardSends || []);
      expect(sends.filter((send) => send.type === 'session.screen_keys').length).toBe(0);
      // The PTY: the turn was NOT interrupted. The footer still reads `esc to interrupt`, and the
      // fixture never printed its interruption line (`Interrupted`), which only a written Esc produces.
      await waitForPhoneTailText(phone, 'esc to interrupt');
      expect(await phoneTailContains(phone, 'Interrupted')).toBe(false);
    } finally {
      if (phone) await phone.context().close().catch(() => { /* expected: context may already be gone */ });
      server.stop();
    }
  });

  // Close works on a panel with no rows (`/status`) and on a menu (`/model`). The
  // panel is `screen` and opens with its terminal pane visible; the picker is `prompt` and draws its
  // rows. In both cases Close sends exactly one Esc and the card hides.
  test('Close works on /status and on /model', async ({ page, browser }) => {
    test.setTimeout(SLASH_PHONE_BUDGET_MS);
    const server = await startSlashAgentDevServer(test.info(), { page });
    let phone = null;
    try {
      await openCTM(page);
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-slash-close-'));
      const sessionId = await server.createSession({ cwd });
      phone = await openPhone(browser, server.url, sessionId);
      await waitForPhoneTailText(phone, READY_MARKER);

      // Record every envelope the CARD sends, tagged with the action key
      // that tap minted, and the OUTCOME the card was handed for that action key — so this test selects
      // the /model Close by ITS action key, never by "the nth POST" (a stray escalated Esc on the /status
      // Close used to shift the index under it and read the wrong answer). `onOutboxResult` is the ONE
      // place an action key meets its server answer. The published api is `Object.freeze`d, so an
      // inherited NON-WRITABLE data property cannot be shadowed by plain assignment — `[[Set]]` refuses
      // and silently leaves the original in place; `Object.defineProperty` is what actually installs the
      // override on the delegating copy.
      await phone.evaluate(() => {
        const card = window.CTMPromptCard;
        window.__ctmCloseSends = [];
        window.__ctmCloseOutcomes = [];
        const wrap = Object.create(card);
        Object.defineProperty(wrap, 'onOutboxResult', {
          configurable: true,
          value: (entry, response) => {
            const result = (response && ((response.result && response.result.result) || response.result)) || {};
            window.__ctmCloseOutcomes.push({
              actionKey: String((entry && entry.actionKey) || ''),
              type: String((entry && entry.type) || ''),
              outcome: String(result.outcome || ''),
              input_effect: result.input_effect,
              keys: result.keys,
            });
            return card.onOutboxResult(entry, response);
          },
        });
        window.CTMPromptCard = wrap;
        const original = card.__state().deps.enqueue;
        card.configure({ deps: { enqueue: (type, body, opts) => {
          window.__ctmCloseSends.push({ type, actionKey: String((opts && opts.actionKey) || ''), keys: body && body.keys });
          return original(type, body, opts);
        } } });
      });
      const escWrites = () => phone.evaluate(() => (window.__ctmCloseSends || [])
        .filter((send) => send.type === 'session.screen_keys'));
      const outcomeFor = (actionKey) => phone.evaluate((key) => (window.__ctmCloseOutcomes || [])
        .find((row) => row.actionKey === key) || null, actionKey);

      // ── /status: the phone's own slash send auto-opens the card on the panel frame. The panel text
      //    must be VISIBLE (`toContainText` on a hidden node is not a body).
      await sendPhoneComposer(phone, '/status');
      await expect(phone.locator('#prompt-card')).toBeVisible({ timeout: SLASH_PHONE_BUDGET_MS });
      const grid = phone.locator('#prompt-card .screen-grid');
      await expect(grid).toBeVisible();
      await expect(grid).toContainText('Status');
      expect((await grid.innerText()).trim().length).toBeGreaterThan(0);
      await saveEvidenceShot(phone, 'after-status-open.png');

      // Close = ONE Esc, settled by the server; the card hides and the fixture dismisses its panel.
      await phone.locator('#prompt-card .prompt-close').click();
      await phone.waitForFunction(() => window.CTMPromptCard.__state().closeState === 'closed', null, { timeout: SLASH_PHONE_BUDGET_MS });
      // The /status Close writes EXACTLY ONE `session.screen_keys` — no automatic escalation Esc.
      // Pre-fix this could be two: releasing the geometry borrow on the first Esc resized the PTY, the
      // panel redrew with a newer SEQ, the walk escalated to `escalation: 2`, and that extra Esc came back
      // `already_closed` — which the old `from: 1` selection then read as the /model Close's answer.
      const statusWrites = await escWrites();
      expect(statusWrites.length, 'the /status Close writes exactly one session.screen_keys').toBe(1);
      const statusKey = statusWrites[0].actionKey;
      const statusClose = await waitFor(() => outcomeFor(statusKey), { timeoutMs: STEP_TIMEOUT_MS, label: 'the /status Close outcome' });
      expect(statusClose.input_effect).toBe('typed');
      expect(statusClose.keys).toEqual(['esc']);
      await expect(phone.locator('#prompt-card')).toBeHidden();
      await waitForPhoneTailText(phone, 'Status dialog dismissed');

      // ── /model: reopen the card and drive /model through the card's own text row. The card shows the
      //    foot (and with it the text row) only for a pane-body class or while it waits for a send's
      //    frame, so — exactly as in the prompt-card test above — this reopens as the slash send it is, not as
      //    a plain manual open over the fixture's `ready` composer (which would have no text row).
      await phone.evaluate((id) => window.CTMPromptCard.open(id, { reason: 'slash-send', command: '/model' }), sessionId);
      await expect(phone.locator('#prompt-card')).toBeVisible();
      // The card covers the detail composer, so the card's own text row is the phone's real path. The
      // pane still needs the owner's tap (the `ready` composer draws no pane); the TEXT ROW does not
      // (it rides the foot, which stays up until this send's frame lands).
      await phone.locator('#prompt-card .prompt-pane-toggle').click();
      await sendCardText(phone, '/model');
      await expect(grid).toBeVisible();
      await expect(grid).toContainText('Select model:');
      await saveEvidenceShot(phone, 'after-model-open.png');

      await phone.locator('#prompt-card .prompt-close').click();
      // Select the /model Close Esc by ITS OWN action key — the one write that is not the /status
      // tap's — and read its outcome by that key. No index arithmetic, so an extra Esc from either walk
      // can never turn this assertion into a read of the other tap's answer.
      const modelWrite = await waitFor(async () => (await escWrites()).find((send) => send.actionKey !== statusKey) || null,
        { timeoutMs: SLASH_PHONE_BUDGET_MS, label: 'the /model Close Esc' });
      expect(modelWrite.actionKey, 'the /model Close mints its own action key').not.toBe(statusKey);
      const modelClose = await waitFor(() => outcomeFor(modelWrite.actionKey), { timeoutMs: STEP_TIMEOUT_MS, label: 'the /model Close outcome' });
      expect(modelClose.input_effect).toBe('typed');
      expect(modelClose.keys).toEqual(['esc']);
      await expect(phone.locator('#prompt-card')).toBeHidden();
    } finally {
      if (phone) await phone.context().close().catch(() => { /* expected: context may already be gone */ });
      server.stop();
    }
  });

  // The slow-relay condition. A dev instance has no relay, so the
  // phone's fingerprint is still fresh when Close arrives — which is why the no-delay run above cannot
  // exercise the stale case. With frames arriving over a slow, repainting relay the fingerprint is
  // STALE, and the pre-fix guard refused Close with
  // "The screen changed…". `openPhone(…, { relayDelayMs })` proxies the phone's socket and holds every
  // server→phone frame for that long (see the helper). Under the delay the FIXED card still hides AT
  // ONCE on the tap with nothing sent: a `working` frame is no prompt, so the weak
  // fingerprint is never consulted and no Esc is ever written.
  const RELAY_DELAY_MS = 1500;

  test('under a 1500 ms relay delay, Close on a working turn hides the card AT ONCE (0 bytes) and never interrupts', async ({ page, browser }) => {
    test.setTimeout(SLASH_PHONE_BUDGET_MS);
    const server = await startSlashAgentDevServer(test.info(), { page });
    let phone = null;
    try {
      await openCTM(page);
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-slash-relay-work-'));
      const sessionId = await server.createSession({ cwd });
      phone = await openPhone(browser, server.url, sessionId, { relayDelayMs: RELAY_DELAY_MS });
      await waitForPhoneTailText(phone, READY_MARKER);

      // The proxy ENGAGED: it saw the phone's own socket and pushed frames through the hold. Without
      // this the test could pass on an uncalled route and prove nothing.
      const relay = phoneRelay(phone);
      expect(relay.delayMs).toBe(RELAY_DELAY_MS);
      expect(relay.intercepted).toBe(true);
      expect(relay.sockets).toBeGreaterThan(0);
      expect(relay.framesForwarded).toBeGreaterThan(0);

      await sendPhoneComposer(phone, 'work 120');
      await waitForPhoneTailText(phone, 'esc to interrupt');
      await expect.poll(() => phoneBannerVisible(phone), { timeout: SLASH_PHONE_BUDGET_MS }).toBe(false);

      await phone.evaluate((id) => window.CTMPromptCard.open(id, { reason: 'manual' }), sessionId);
      await expect(phone.locator('#prompt-card')).toBeVisible();
      // Same race as the no-delay working-turn test: the card is visible while `bodyMode()` is still
      // 'reading' (no screen frame yet). Under the relay it is held an EXTRA 1500 ms, so WAIT for the
      // working sentence rather than reading the body the instant the card appears.
      await expect.poll(async () => (await phoneCardBody(phone)).stateText, { timeout: SLASH_PHONE_BUDGET_MS })
        .toBe('The agent is working. Nothing to answer.');
      const body = await phoneCardBody(phone);
      expect(body.stateTextVisible).toBe(true);
      await saveEvidenceShot(phone, 'after-relay-working-open.png');

      // Count every envelope the CARD hands the phone's outbox, so "0 bytes" is counted at
      // the card's own egress (the same wrapper pattern as above).
      await phone.evaluate(() => {
        const card = window.CTMPromptCard;
        const original = card.__state().deps.enqueue;
        window.__ctmCardSends = [];
        card.configure({
          deps: {
            enqueue: (type, body, opts) => {
              window.__ctmCardSends.push({ type, body, opts });
              return original(type, body, opts);
            },
          },
        });
      });
      await phone.locator('#prompt-card .prompt-close').click();
      // A `working` frame is no prompt: the sheet hides ON THE TAP ITSELF, synchronously, even with a
      // 1500 ms relay holding every server frame — nothing is sent, so there is nothing to wait on.
      await expect(phone.locator('#prompt-card')).toBeHidden();
      expect(await phoneCardState(phone)).toMatchObject({ open: false, closeState: 'closed' });
      const sends = await phone.evaluate(() => window.__ctmCardSends || []);
      expect(sends.filter((send) => send.type === 'session.screen_keys').length).toBe(0);
      // The PTY: the turn was NOT interrupted — a written Esc would have painted the fixture's
      // `Interrupted` line, which the pre-fix Close did.
      await waitForPhoneTailText(phone, 'esc to interrupt');
      expect(await phoneTailContains(phone, 'Interrupted')).toBe(false);
    } finally {
      if (phone) await phone.context().close().catch(() => { /* expected: context may already be gone */ });
      server.stop();
    }
  });

  test('under a 1500 ms relay delay, Close on /status writes one Esc and is never refused screen_changed', async ({ page, browser }) => {
    test.setTimeout(SLASH_PHONE_BUDGET_MS);
    const server = await startSlashAgentDevServer(test.info(), { page });
    let phone = null;
    try {
      await openCTM(page);
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-slash-relay-status-'));
      const sessionId = await server.createSession({ cwd });
      phone = await openPhone(browser, server.url, sessionId, { relayDelayMs: RELAY_DELAY_MS });
      await waitForPhoneTailText(phone, READY_MARKER);
      expect(phoneRelay(phone).intercepted).toBe(true);

      await sendPhoneComposer(phone, '/status');
      await expect(phone.locator('#prompt-card')).toBeVisible({ timeout: SLASH_PHONE_BUDGET_MS });
      const grid = phone.locator('#prompt-card .screen-grid');
      await expect(grid).toBeVisible();
      await expect(grid).toContainText('Status');
      await saveEvidenceShot(phone, 'after-relay-status-open.png');

      await phone.locator('#prompt-card .prompt-close').click();
      const statusClose = await waitForRemoteOutcome(phone, 'session.screen_keys');
      // The owner's bug, under the owner's own condition: a stale fingerprint (the relay lag) must NOT
      // refuse the Close. On the pre-fix tree this same step answered `screen_changed`.
      expect(statusClose.outcome).not.toBe('screen_changed');
      expect(statusClose.input_effect).toBe('typed');
      expect(statusClose.keys).toEqual(['esc']);
      await expect(phone.locator('#prompt-card')).toBeHidden();
      await waitForPhoneTailText(phone, 'Status dialog dismissed');
    } finally {
      if (phone) await phone.context().close().catch(() => { /* expected: context may already be gone */ });
      server.stop();
    }
  });

  // The fixture's LAYERED `/config` panel -- the shape the real
  // Claude Code /config has on v2.1.332, where Esc #1 leaves the search field and Esc #2 closes the
  // panel (tests/fixtures/slash-command-agent/claude::configPanelLines). On the phone ONE Close tap
  // must walk it out -- the card sends the next Esc itself, through the SAME guarded Close path -- and
  // land the owner back on the ready composer. The phone's timeline must never fall back to
  // "No transcript is available yet." while the session is live. TWO Escs (not three) is also the
  // regression guard for the secondary `/config`-in-the-search-box report: a send that had reached the
  // panel's search box would need a third Esc.
  test('ONE Close tap walks the fixture\'s layered /config panel out, and the timeline never reads "No transcript is available yet."', async ({ page, browser }) => {
    test.setTimeout(SLASH_PHONE_BUDGET_MS);
    const server = await startSlashAgentDevServer(test.info(), { page });
    let phone = null;
    try {
      await openCTM(page);
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-slash-config-'));
      const sessionId = await server.createSession({ cwd });
      phone = await openPhone(browser, server.url, sessionId);
      await waitForPhoneTailText(phone, READY_MARKER);

      // Count every envelope the CARD hands the phone's outbox (its own `deps.enqueue` is wrapped, never
      // replaced), so "one Esc per settled frame, through the guarded path" is counted, not inferred.
      // The card's own visible text rides along: whether the panel's search box held the command text
      // (the owner's secondary report) is then readable off the ESC EVIDENCE, not argued.
      await phone.evaluate(() => {
        const card = window.CTMPromptCard;
        const original = card.__state().deps.enqueue;
        window.__ctmCardSends = [];
        card.configure({
          deps: {
            enqueue: (type, body, opts) => {
              const pane = document.getElementById('prompt-card');
              window.__ctmCardSends.push({
                type,
                body,
                opts,
                cardText: String((pane && pane.innerText) || '').slice(0, 400),
              });
              return original(type, body, opts);
            },
          },
        });
      });

      // The phone's own slash send opens the card and the fixture paints its layered panel.
      await sendPhoneComposer(phone, '/config');
      await waitForPhoneTailText(phone, 'Settings');
      await waitForPhoneTailText(phone, 'Esc to go back'); // the SEARCH level's footer: Esc #1 is not the last
      expect((await phoneCardState(phone)).open).toBe(true);
      // The tail frames and the phone's own POST log live on the helper's NODE-side page object
      // (`openPhone` sets `page.__ctmSlashPhone`), not on `window` -- read them from here.
      const panelFrame = (() => {
        const frames = phone.__ctmSlashPhone.tailFrames;
        const last = frames[frames.length - 1] || { text: '' };
        return {
          seq: last.seq,
          searchRow: (String(last.text).split('\n').find((line) => line.includes('⌕')) || '').trim(),
          remotePosts: phone.__ctmSlashPhone.remoteResults.map((entry) => `${entry.requestType}#${entry.status}:${JSON.stringify(entry.payload && entry.payload.outcome)}`),
        };
      })();

      // With the card up on a LIVE screen the timeline is never the bald empty sentence.
      const timeline = phone.locator('#detail-messages');
      await expect(timeline).not.toContainText('No transcript is available yet.');

      // The owner's ONE tap on Close.
      await phone.locator('#prompt-card .prompt-close').click();
      await phone.waitForFunction(
        () => window.CTMPromptCard.__state().closeState === 'closed',
        null,
        { timeout: SLASH_PHONE_BUDGET_MS },
      );

      // Every Esc that came out of that ONE tap, all of them the same guarded Close write
      // (`intent: 'close'`), never a bare key. EXACTLY TWO, and no band around it: the fixture's clean `/config` is search level → body → closed. THREE would mean a keystroke
      // the owner never typed into the panel reached its search box — the box reads `⌕ /config` when the
      // phone's send was retyped while the panel was open (`configSearch` in the fixture), which the
      // one-Esc-per-layer rule then has to peel before the panel closes. The count is the cleanliness
      // proof, so it is stated as the exact number, not a range.
      const sends = await phone.evaluate(() => window.__ctmCardSends);
      const escSends = sends.filter((send) => send.type === 'session.screen_keys'
        && Array.isArray(send.body.keys) && send.body.keys.length === 1 && send.body.keys[0] === 'esc');
      expect(escSends.length).toBe(2);
      for (const send of escSends) expect(send.body.intent).toBe('close');
      // The first Close tap is the owner's own and carries no escalation marker; the card's AUTOMATIC
      // Esc (#2) marks itself, so the server can refuse it if the live screen is no longer a panel.
      expect('escalation' in escSends[0].body).toBe(false);
      expect(escSends[1].body.escalation).toBe(2);
      expect(escSends[escSends.length - 1].body.seen_validator).toBeTruthy(); // the last Esc names the frame the owner is looking at

      // "Back at ready", the phone's own way: `Config dialog dismissed` is printed by the fixture's
      // panel-CLOSE branch alone (independent proof that the LAST Esc, not the first, is the one that
      // landed), and the settled frame's own CLASS -- the one the card settled `closed` on -- is `ready`.
      await waitForPhoneTailText(phone, 'Config dialog dismissed');
      expect(await phone.evaluate(() => window.CTMPromptCard.__state().screenClass)).toBe('ready');
      await expect(phone.locator('#prompt-card')).toBeHidden();

      // AFTER Close, the timeline still shows content, and never the empty sentence.
      await expect(timeline).not.toContainText('No transcript is available yet.');
      await waitFor(async () => (await phone.locator('#detail-messages > *').count()) > 0,
        { timeoutMs: STEP_TIMEOUT_MS, label: 'at least one timeline row after Close' });

      // Evidence: the shot, plus the phone's own last three tail frames (what the timeline above was
      // built from) and the panel frame's search row, so both claims are reviewable without a re-run.
      const shotDir = path.resolve(__dirname, '../../../../.lane/evidence/phone-sheet');
      fs.mkdirSync(shotDir, { recursive: true });
      await phone.screenshot({ path: path.join(shotDir, 'render-config-after-close.png') });
      const frames = phone.__ctmSlashPhone.tailFrames;
      const tailDump = {
        frames: frames.length,
        last: frames.slice(-3).map((frame) => ({ seq: frame.seq, text: frame.text })),
        timelineHtml: await phone.evaluate(() => String(document.getElementById('detail-messages')?.innerHTML || '')),
      };
      fs.writeFileSync(path.join(shotDir, 'render-config-after-close.json'), JSON.stringify({
        panelFrame,
        escCount: escSends.length,
        escBodies: escSends.map((send) => send.body),
        // What the CARD was showing when each Esc went out: the panel's search row reads `⌕ /config`
        // (the command text sitting in the box, the owner's secondary report) or `⌕ Search settings…`.
        escContexts: escSends.map((send) => send.cardText),
        tailDump,
      }, null, 2));
    } finally {
      if (phone) await phone.context().close().catch(() => { /* expected: context may already be gone */ });
      server.stop();
    }
  });

  // The key bar is PINNED -- a flex SIBLING below the scrolling pane, never `position: sticky|fixed` -- so
  // at 390x844 the way out is on screen with the terminal body unscrolled, and a tall panel can never push
  // it below the fold. The DOM double the unit tests use has no layout and no `elementFromPoint`, so the
  // geometry half is proved HERE, against real Chromium. The panel is fed through the card's own
  // public `onTailFrame` (the same call app.js makes) so its row count and class are exact: the first
  // check wants a `screen` class with >= 44 rows, the last a `prompt` class.
  test('the prompt foot is pinned inside the 390x844 viewport', async ({ page, browser }) => {
    test.setTimeout(SLASH_PHONE_BUDGET_MS);
    const server = await startSlashAgentDevServer(test.info(), { page });
    let phone = null;
    try {
      await openCTM(page);
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-slash-foot-'));
      const sessionId = await server.createSession({ cwd });
      phone = await openPhone(browser, server.url, sessionId);
      await waitForPhoneTailText(phone, READY_MARKER);
      expect(phone.viewportSize()).toEqual({ width: 390, height: 844 });

      // Feed a styled frame the way app.js does. `screen` is 60 rows -- well past the >= 44 the check
      // asks for -- so the pane overflows the viewport and a naive in-flow foot would fall off it.
      const feed = async (screenClass, rowCount) => {
        await phone.evaluate(({ id, cls, rows }) => {
          const lines = [];
          for (let i = 0; i < rows; i += 1) lines.push([[`row ${i} - the quick brown fox jumps over the lazy dog`, 0, null, null]]);
          window.CTMPromptCard.onTailFrame({
            id,
            seq: 10_000 + rows,
            screen: {
              fingerprint: `fp-${cls}`, validator: `v-${cls}`,
              interactive: { active: true, reason: 'composer_absent', screenClass: cls },
              modes: { mouse: { encoding: 'sgr' } }, appCursor: false, bracketedPaste: false,
              lines, cursor: { x: 0, y: 0, visible: true }, prompt: null, links: [], rows, cols: 200,
            },
          });
        }, { id: sessionId, cls: screenClass, rows: rowCount });
      };

      await phone.evaluate((id) => window.CTMPromptCard.open(id, { reason: 'manual' }), sessionId);
      await expect(phone.locator('#prompt-card')).toBeVisible();
      // Feed the panel, then READ it back: if the session's own (pre-send composer) frame lands after
      // ours and overwrites the class, the poll feeds again. No sleep, no assumption about ordering.
      const panelRows = async (cls, rows) => {
        await feed(cls, rows);
        await expect.poll(async () => {
          const count = await phone.locator('#prompt-card .screen-grid .screen-row').count();
          if (count < rows) await feed(cls, rows);
          return count;
        }, { timeout: STEP_TIMEOUT_MS * 4, message: `the fed ${cls}-class panel (${rows} rows) is drawn` })
          .toBeGreaterThanOrEqual(Math.min(rows, 44));
      };
      await panelRows('screen', 60);
      expect(await phone.evaluate(() => window.CTMPromptCard.__state().screenClass)).toBe('screen');

      // ── The foot -- and its Esc -- is inside the viewport, and the body is at scrollTop 0 ──
      const viewport = phone.viewportSize();
      const keybar = phone.locator('#prompt-card .prompt-foot .prompt-keybar');
      await expect(keybar).toBeVisible();
      const keybarBox = await keybar.boundingBox();
      const escBox = await phone.locator('#prompt-card .prompt-foot .prompt-key[data-screen-key="esc"]').boundingBox();
      expect(keybarBox).not.toBeNull();
      expect(escBox).not.toBeNull();
      expect(keybarBox.x).toBeGreaterThanOrEqual(0);
      expect(keybarBox.y).toBeGreaterThanOrEqual(0);
      expect(keybarBox.x + keybarBox.width).toBeLessThanOrEqual(viewport.width + 1);
      expect(keybarBox.y + keybarBox.height).toBeLessThanOrEqual(viewport.height + 1);
      expect(escBox.y + escBox.height).toBeLessThanOrEqual(viewport.height + 1);
      expect(await phone.evaluate(() => document.querySelector('#prompt-card .prompt-body').scrollTop)).toBe(0);
      expect(await phone.evaluate(() => (document.scrollingElement ? document.scrollingElement.scrollTop : 0))).toBe(0);
      // The tap lands on the Esc itself: no overlay, no sticky-drift -- elementFromPoint at its centre
      // resolves to (or inside) the Esc button.
      const hit = await phone.evaluate(({ x, y }) => {
        const node = document.elementFromPoint(x, y);
        return !!(node && node.closest && node.closest('.prompt-key[data-screen-key="esc"]'));
      }, { x: Math.round(escBox.x + escBox.width / 2), y: Math.round(escBox.y + escBox.height / 2) });
      expect(hit).toBe(true);
      // The foot is a flex SIBLING of the body, not inside the scroller -- scrolling the panel can never
      // move it (the whole point of pinning it; this check fails if it ever returns inside the scroller).
      const structure = await phone.evaluate(() => {
        const foot = document.querySelector('#prompt-card .prompt-foot');
        const body = document.querySelector('#prompt-card .prompt-body');
        return {
          inBody: !!(foot && body && body.contains(foot)),
          inPane: !!(foot && foot.closest('.prompt-terminal')),
          parentId: foot && foot.parentNode ? foot.parentNode.id : null,
          kids: foot ? Array.from(foot.children).map((node) => node.className) : [],
        };
      });
      expect(structure.inBody).toBe(false);
      expect(structure.inPane).toBe(false);
      expect(structure.parentId).toBe('prompt-card');
      expect(structure.kids).toEqual(['prompt-keybar', 'prompt-digit-row', 'prompt-textrow']);

      // ── The foot's own CSS -- flex: none, a safe-area bottom padding, no sticky/fixed ──
      const css = await phone.evaluate(() => {
        const foot = document.querySelector('#prompt-card .prompt-foot');
        const cs = getComputedStyle(foot);
        const authored = [];
        for (const sheet of Array.from(document.styleSheets)) {
          let rules = null;
          try { rules = sheet.cssRules; } catch (err) { rules = null; /* expected: a cross-origin sheet is unreadable; app.css is same-origin */ }
          for (const rule of Array.from(rules || [])) {
            if (rule.selectorText && rule.selectorText.includes('.prompt-foot')) authored.push(String(rule.cssText));
          }
        }
        return {
          position: cs.position, flexGrow: cs.flexGrow, flexShrink: cs.flexShrink,
          paddingBottom: cs.paddingBottom, authored: authored.join('\n'),
        };
      });
      expect(css.position).not.toBe('sticky');
      expect(css.position).not.toBe('fixed');
      expect(css.flexGrow).toBe('0');
      expect(css.flexShrink).toBe('0');
      expect(parseFloat(css.paddingBottom)).toBeGreaterThanOrEqual(8);
      expect(css.authored).toContain('safe-area-inset-bottom');
      expect(css.authored).not.toMatch(/position:\s*(sticky|fixed)/);

      // ── "Hide terminal" hides the PANE, never the way out. The session's own frames
      //    (its `ready` composer) keep arriving and can flip the class back between reads, so force a
      //    `screen` frame each turn and keep tapping until the pane is hidden WITH the foot up --
      //    re-fed, never slept, no assumption that our frame is the last one to land.
      const paneToggle = phone.locator('#prompt-card .prompt-pane-toggle');
      const escKey = phone.locator('#prompt-card .prompt-foot .prompt-key[data-screen-key="esc"]');
      await expect.poll(async () => {
        await feed('screen', 60);
        const terminal = phone.locator('#prompt-card .prompt-terminal');
        if (await terminal.isVisible()) await paneToggle.click();
        return (await terminal.isHidden()) && (await keybar.isVisible()) && (await escKey.isVisible());
      }, { timeout: STEP_TIMEOUT_MS * 4, message: '"Hide terminal" hides the pane but keeps the foot (keybar + Esc)' }).toBe(true);

      // ── A `prompt`-class card shows the foot too (the foot shows for screen/prompt/unknown) ──
      await expect.poll(async () => {
        await feed('prompt', 12);
        return (await phone.locator('#prompt-card .prompt-foot').isVisible()) && (await keybar.isVisible());
      }, { timeout: STEP_TIMEOUT_MS * 4, message: 'a prompt-class card shows the foot' }).toBe(true);
    } finally {
      if (phone) await phone.context().close().catch(() => { /* expected: context may already be gone */ });
      server.stop();
    }
  });
});

// ── Phone geometry borrow ─────────────────────────────────────────────────────
// The owner's complaint, at 390x844, against a fixture session whose terminal is WIDER than the phone:
// (1) the grid was drawn as unreadable miniature text — the `--screen-fit` shrink; (2) the page stayed
// blank until the terminal was tapped. This test drives the phone's own path (`/status` from the detail
// composer, the card auto-opening on the panel frame) and holds the fix to four things:
//   * the grid keeps a >= 12 px font, carries no scale transform, and scrolls sideways;
//   * the phone BORROWS the terminal's geometry at its own column count, transiently;
//   * the server's next styled frame is drawn at those columns (`frame cols === phone cols`),
//     so the grid no longer needs to scroll sideways, and Close releases it back to the session's own
//     columns (the DESKTOP's fit, read live — the create-time `cols` is only a seed);
//   * the header does not collapse: title on one line, nothing overlapping it, and every
//     header control is a >= 44 px tap target.
//
// The borrow's server side is `lib/session-geometry-borrow.js` plus the `session.screen_geometry`
// arm of the client frame handler; without it the `frame cols === phone cols` assertion is the
// one that fails, because the phone's borrow is sent but nothing redraws the PTY at it.
test.describe('Phone geometry borrow', () => {
  test('the phone borrows the terminal geometry and the grid stays readable at 390x844', async ({ page, browser }) => {
    test.setTimeout(SLASH_PHONE_BUDGET_MS);
    const server = await startSlashAgentDevServer(test.info(), { page });
    let phone = null;
    try {
      await openCTM(page);
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-slash-geometry-'));
      // The terminal starts WIDER than the phone, so the borrow has something to win back and the
      // pre-borrow screen is genuinely unreadable at 390 px.
      const sessionId = await createSession(page, 'claude', [], { cwd, env: {}, readyText: READY_MARKER, cols: 160 });
      phone = await openPhone(browser, server.url, sessionId);
      await waitForPhoneTailText(phone, READY_MARKER);
      // The session's OWN width is whatever the DESKTOP client fitted its terminal to (the create-time
      // `cols: 160` is only the seed — the desktop's xterm sends its own `resize` once it lays out), so
      // read it rather than assuming 160: this is the value the terminal must come back to on release.
      const natural = await getTerminalDimensions(page, sessionId);
      expect(natural).not.toBeNull();
      const naturalCols = Number(natural.cols);
      expect(naturalCols).toBeGreaterThan(40);

      // Count every envelope the card hands the phone's outbox, so the BORROW's own `cols` (the phone's
      // computed width) and the Release are read off the wire, not inferred from the DOM.
      await phone.evaluate(() => {
        const card = window.CTMPromptCard;
        const original = card.__state().deps.enqueue;
        window.__ctmCardSends = [];
        card.configure({
          deps: {
            enqueue: (type, body, opts) => {
              window.__ctmCardSends.push({ type, body, opts });
              return original(type, body, opts);
            },
          },
        });
      });

      // The phone sends the slash command; the panel frame auto-opens the card, and a
      // `prompt`/`terminal` class shows the pane by default.
      await sendPhoneComposer(phone, '/status');
      const pane = phone.locator('#prompt-card .prompt-terminal');
      await expect(pane).toBeVisible({ timeout: SLASH_PHONE_BUDGET_MS });
      const grid = phone.locator('#prompt-card .screen-grid');
      await expect(grid).toContainText('Esc to close');

      // No shrink — a >= 12 px font, no scale transform, and `overflow-x: auto` so it
      // scrolls sideways rather than scaling down.
      const computed = await grid.evaluate((node) => {
        const style = getComputedStyle(node);
        return { fontSize: parseFloat(style.fontSize), transform: style.transform, overflowX: style.overflowX };
      });
      expect(computed.fontSize).toBeGreaterThanOrEqual(12);
      expect(['none', 'matrix(1, 0, 0, 1, 0, 0)']).toContain(computed.transform);
      expect(computed.overflowX).toBe('auto');

      // The phone's own column count, re-derived from the DOM the way the product measures it
      // (public/m/prompt-card-geometry.js: 10 monospace chars at the grid's font, clamped 40..100).
      const phoneWidth = await phone.evaluate(() => {
        const paneEl = document.querySelector('#prompt-card .prompt-terminal');
        const gridEl = document.querySelector('#prompt-card .screen-grid');
        const style = getComputedStyle(gridEl);
        const probe = document.createElement('span');
        probe.style.position = 'absolute';
        probe.style.visibility = 'hidden';
        probe.style.whiteSpace = 'pre';
        probe.style.font = style.font;
        probe.textContent = '0123456789';
        gridEl.parentNode.appendChild(probe);
        const charWidth = probe.getBoundingClientRect().width / 10;
        probe.remove();
        const inner = paneEl.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
        return { cols: Math.max(40, Math.min(100, Math.floor(inner / charWidth))), paneWidth: paneEl.clientWidth, charWidth };
      });
      expect(phoneWidth.cols).toBeGreaterThanOrEqual(40);
      expect(phoneWidth.cols).toBeLessThan(naturalCols);

      // The phone sent the borrow with ITS OWN columns, and the send is TRANSIENT (no outbox
      // entry, never replayed — public/m/app.js `enqueueRemoteAction`).
      const borrows = await phone.evaluate(() => (window.__ctmCardSends || []).filter((send) => send.type === 'session.screen_geometry' && send.body.op === 'borrow'));
      expect(borrows.length).toBeGreaterThanOrEqual(1);
      expect(borrows[borrows.length - 1].body.cols).toBe(phoneWidth.cols);
      expect(borrows[borrows.length - 1].opts).toMatchObject({ transient: true });

      // The SERVER's next styled frame is drawn at the phone's columns. Bounded wait, then the
      // explicit assertion is the verdict (so the failure names the value, not only a timeout).
      const frameCols = () => phone.evaluate(() => {
        const screen = window.CTMPromptCard.__state().screen;
        return screen ? screen.cols : 0;
      });
      await waitFor(() => frameCols().then((cols) => cols === phoneWidth.cols), { timeoutMs: STEP_TIMEOUT_MS, label: 'a frame redrawn at the phone\'s own columns' })
        .catch(() => { /* expected: a missing server handler times out here; the assertion below is the verdict */ });
      expect(await frameCols()).toBe(phoneWidth.cols);
      const overflow = await grid.evaluate((node) => ({ scrollWidth: node.scrollWidth, paneWidth: document.querySelector('#prompt-card .prompt-terminal').clientWidth }));
      expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.paneWidth + 1);

      // The redrawn frame above has `cols === phoneWidth.cols`, so a borrow whose
      // condition re-tested the WIDTH on every frame would release HERE, the server would restore the
      // desktop width, the next frame would be wide again and the phone would re-borrow — once per frame,
      // forever. Prove the lease is held instead: wait past ONE renewal by message, never by clock — the
      // next `borrow` envelope is the renewal timer's own send (10 s later), and the assertion is on the
      // count, so a missing renewal is a named failure rather than a bare timeout.
      const borrowCount = () => phone.evaluate(() => (window.__ctmCardSends || [])
        .filter((send) => send.type === 'session.screen_geometry' && send.body.op === 'borrow').length);
      const releaseCount = () => phone.evaluate(() => (window.__ctmCardSends || [])
        .filter((send) => send.type === 'session.screen_geometry' && send.body.op === 'release').length);
      const seenBefore = await borrowCount();
      await waitFor(() => borrowCount().then((n) => n > seenBefore), { timeoutMs: STEP_TIMEOUT_MS, label: 'the borrow renewal (a second `borrow` envelope), not a clock' })
        .catch(() => { /* expected: the renewal is 10 s out; the assertion below is the verdict */ });
      expect(await borrowCount()).toBeGreaterThan(seenBefore);
      expect(await releaseCount()).toBe(0);
      // ...and the redrawn (phone-width) frame is still the one on screen: the lease never bounced back
      // to the desktop width in between.
      expect(await frameCols()).toBe(phoneWidth.cols);
      const renewed = await phone.evaluate(() => (window.__ctmCardSends || [])
        .filter((send) => send.type === 'session.screen_geometry' && send.body.op === 'borrow'));
      expect(renewed[renewed.length - 1].body.cols).toBe(phoneWidth.cols);

      // The header does not collapse at 390 px — no horizontal overflow, the title is ONE
      // line (an ellipsis is fine), no control overlaps it, and every control is a >= 44 px target.
      const head = await phone.locator('#prompt-card .prompt-head').evaluate((node) => ({ scrollWidth: node.scrollWidth, clientWidth: node.clientWidth }));
      expect(head.scrollWidth).toBeLessThanOrEqual(head.clientWidth + 1);
      const title = await phone.locator('#prompt-card .prompt-title').evaluate((node) => {
        const style = getComputedStyle(node);
        const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.2;
        return { scrollWidth: node.scrollWidth, clientWidth: node.clientWidth, height: node.getBoundingClientRect().height, lineHeight };
      });
      expect(title.scrollWidth).toBeLessThanOrEqual(title.clientWidth + 1);
      expect(title.height).toBeLessThanOrEqual(title.lineHeight * 1.8);
      const textBox = await phone.locator('#prompt-card .prompt-head-text').boundingBox();
      const buttons = phone.locator('#prompt-card .prompt-head-actions button');
      const buttonCount = await buttons.count();
      expect(buttonCount).toBeGreaterThanOrEqual(4);
      for (let i = 0; i < buttonCount; i += 1) {
        const box = await buttons.nth(i).boundingBox();
        expect(box.height).toBeGreaterThanOrEqual(44);
        const overlaps = box.x < textBox.x + textBox.width && textBox.x < box.x + box.width
          && box.y < textBox.y + textBox.height && textBox.y < box.y + box.height;
        expect(overlaps, `header control ${i} must not overlap the title block`).toBe(false);
      }

      // Close releases the borrow, and the release is transient too. The count is
      // EXACT — the renewal above proved no release was sent while the lease was held, so this Close is
      // the one and only release (a second one would be a torn-down lease releasing twice).
      await phone.locator('#prompt-card .prompt-close').click();
      await expect(phone.locator('#prompt-card')).toBeHidden({ timeout: SLASH_PHONE_BUDGET_MS });
      const releases = await phone.evaluate(() => (window.__ctmCardSends || []).filter((send) => send.type === 'session.screen_geometry' && send.body.op === 'release'));
      expect(releases.length).toBe(1);
      expect(releases[releases.length - 1].opts).toMatchObject({ transient: true });

      // Reopen the card the owner's way and read a FRESH styled frame: the release handed the terminal
      // back to its OWN columns (the desktop's fit, read above).
      await phone.evaluate((id) => window.CTMPromptCard.open(id, { reason: 'manual' }), sessionId);
      await expect(phone.locator('#prompt-card')).toBeVisible();
      await waitFor(() => frameCols().then((cols) => cols === naturalCols), { timeoutMs: STEP_TIMEOUT_MS, label: 'the terminal back at its own columns' })
        .catch(() => { /* expected: a missing server handler times out here; the assertion below is the verdict */ });
      expect(await frameCols()).toBe(naturalCols);
    } finally {
      if (phone) await phone.context().close().catch(() => { /* expected: context may already be gone */ });
      server.stop();
    }
  });

  // A real-CLI walk (390x844) found that on a screen whose body is a list of
  // option rows (`/config`, `/model`, `/context`, `/agents`) the terminal pane lived BELOW the fold -- the
  // owner tapped "Show terminal" and nothing appeared to happen (the pane's top was at y≈1390). The
  // owner's own tap must bring the pane into view; a frame render never scrolls the card.
  //
  // The fixture's rows-class screen is the `/model` picker (4 rows), which is short: at the full 844
  // px height its pane is already inside the viewport, so the assertion would be vacuous. This test opens
  // the phone at the same 390 px WIDTH and the height a phone has with its soft keyboard up (320 px),
  // where the pane genuinely starts below the fold -- and it asserts that precondition first, so the test
  // can never silently go vacuous if the fixture or the card's CSS changes.
  test('the owner\'s Show terminal brings the pane into view on a rows-class screen', async ({ page, browser }) => {
    test.setTimeout(SLASH_PHONE_BUDGET_MS);
    const server = await startSlashAgentDevServer(test.info(), { page });
    let phone = null;
    try {
      await openCTM(page);
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-slash-reveal-'));
      const sessionId = await server.createSession({ cwd });
      phone = await openPhone(browser, server.url, sessionId, { viewport: { width: 390, height: 320 } });
      await waitForPhoneTailText(phone, READY_MARKER);

      // The geometry-borrow scenario, reached the owner's way: a slash command from the phone auto-opens the card on
      // the frame that carries the screen verdict. `/model` draws option rows, so the card's body is the
      // rows block and the pane is HIDDEN by default (`bodyMode() === 'rows'`, isPaneOpen() false).
      await sendPhoneComposer(phone, '/model');
      await expect(phone.locator('#prompt-card')).toBeVisible({ timeout: SLASH_PHONE_BUDGET_MS });
      const rows = phone.locator('#prompt-card .prompt-options .prompt-option');
      await expect(rows.first()).toContainText('claude-fake-');
      const pane = phone.locator('#prompt-card .prompt-terminal');
      await expect(pane).toBeHidden();
      await expect(phone.locator('#prompt-card .prompt-pane-toggle')).toHaveText('Show terminal');

      // The precondition the walk hit: while the pane is hidden, its natural slot sits BELOW the fold.
      // A hidden node has no box, so the slot is computed from the rows block above it (its own
      // margin-top/border-top, read from the computed style, still resolve for a display:none node).
      const before = await phone.evaluate(() => {
        const card = document.querySelector('#prompt-card');
        const body = card.querySelector('.prompt-body');
        const paneEl = card.querySelector('.prompt-terminal');
        const style = getComputedStyle(paneEl);
        const naturalTop = card.querySelector('.prompt-options').getBoundingClientRect().bottom
          + (parseFloat(style.marginTop) || 0) + (parseFloat(style.borderTopWidth) || 0);
        return { naturalTop, innerHeight: window.innerHeight, scrollTop: body.scrollTop };
      });
      expect(before.naturalTop, 'the pane must start below the fold, or this test proves nothing').toBeGreaterThanOrEqual(before.innerHeight);
      expect(before.scrollTop).toBe(0);

      // The OWNER's tap: `openTerminal()` -> render() -> revealPane().
      await phone.locator('#prompt-card .prompt-pane-toggle').click();
      await expect(pane).toBeVisible();
      const after = await phone.evaluate(() => {
        const card = document.querySelector('#prompt-card');
        const body = card.querySelector('.prompt-body');
        const box = card.querySelector('.prompt-terminal').getBoundingClientRect();
        const container = body.getBoundingClientRect();
        return {
          top: box.top,
          innerHeight: window.innerHeight,
          scrollTop: body.scrollTop,
          offsetFromContainerTop: box.top - container.top,
          maxScroll: Math.max(0, body.scrollHeight - body.clientHeight),
        };
      });
      // The core assertion: the pane's top is on screen (and not hidden under the header).
      expect(after.top).toBeGreaterThan(0);
      expect(after.top).toBeLessThan(after.innerHeight);
      // ...and it got there by scrolling the card's OWN container (the reveal contract): the pane's top is
      // at the container's top, or the container is already scrolled as far as it goes.
      expect(after.scrollTop).toBeGreaterThan(0);
      expect(after.scrollTop === after.maxScroll || after.offsetFromContainerTop <= 1).toBe(true);
    } finally {
      if (phone) await phone.context().close().catch(() => { /* expected: context may already be gone */ });
      server.stop();
    }
  });

});

/** Type `text` into the CARD's own text row and press Send -- the card covers the detail
 *  composer, so this is the phone's real path to the PTY while the card is open. */
async function sendCardText(page, text) {
  await page.locator('#prompt-card .prompt-text-input').fill(text);
  await page.locator('#prompt-card .prompt-send').click();
}

/**
 * The card must stay CLOSED. Both halves of the barrier are state, never a clock (the timing ratchet,
 * which forbids a sleep as synchronization): the auto-open for a phone slash send happens on the FIRST
 * frame that carries `screen`, so a wrong implementation shows the card on the next frame or never.
 * This waits for one more tail frame than the harness had already seen -- or, whichever comes first,
 * one turn of the PAGE's own event loop, by which point the page's ws message handler for every frame
 * the harness has already recorded has been queued ahead of it and has run.
 */
async function expectCardStaysClosed(phone) {
  const state = phone.__ctmSlashPhone;
  const target = state.tailFrames.length + 1;
  await Promise.race([
    waitFor(() => state.tailFrames.length >= target, { timeoutMs: STEP_TIMEOUT_MS, label: 'one more terminal-tail frame' }),
    phone.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0))),
  ]);
  expect((await phoneCardState(phone)).open).toBe(false);
  await expect(phone.locator('#prompt-card')).toBeHidden();
}

/** Just the reasons the TRIGGER has opened the card for, in order ('slash-send' | 'refusal' |
 *  'manual'). Nothing else in the shell calls `open`, so this is the auto-open count itself. */
async function phoneOpenReasons(phone) {
  return phone.evaluate(() => (window.__ctmCardOpens || []).map((entry) => entry.reason));
}

/**
 * Hide the card the way the owner does: tap the card's own `‹ Back` control. `#prompt-card` is `fixed; inset: 0; z-index: 60`, so while it is up nothing under it
 * can be tapped -- and no trigger ever closes it, so the spec taps the card's own
 * one-tap-out control rather than clicking something the product does not have. `‹ Back` sends NO key:
 * it only hides the sheet.
 *
 * Hiding must NOT kill the phone's detail tail. The card hands the session back to the
 * app (`onCardHide` -> `subscribeActiveStream`, re-subscribed through the app's own path), so frames
 * for the detail session keep arriving -- the spec no longer re-opens the detail view by hand, and a
 * hide that had dropped the tail would now fail loudly on the next `waitForPhoneTailText`.
 */
async function hidePhoneCard(phone) {
  await phone.locator('#prompt-card .prompt-back').click();
  await expect(phone.locator('#prompt-card')).toBeHidden();
}

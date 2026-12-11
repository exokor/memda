// @ts-check
const { defineConfig } = require('@playwright/test');
const path = require('path');
const { resolveRenderGlobalTimeout } = require('./render-suite-budget');
const { resolveBrowserLaunchOptions } = require('./browser-launch-options');
const { CURATED_PLAYWRIGHT_TEST_MATCH } = require('../../../../tools/curated-browser-membership');

const useNativeGpu = process.env.CTM_RENDER_NATIVE_GPU === '1';
const traceMode = process.env.CTM_RENDER_TRACE === 'off' ? 'off' : 'retain-on-failure';
const executablePath = process.env.CTM_PLAYWRIGHT_EXECUTABLE_PATH || undefined;

module.exports = defineConfig({
  testDir: __dirname,
  // Independent audit runs can keep screenshots and traces in their own directory.
  ...(process.env.CTM_RENDER_OUTPUT_DIR ? { outputDir: path.resolve(process.env.CTM_RENDER_OUTPUT_DIR) } : {}),
  reporter: [['list'], [path.join(__dirname, 'helpers', 'quarantine-reporter.js'), {
    projectRoot: path.resolve(__dirname, '../..'),
    summaryFile: process.env.CTM_RENDER_OUTPUT_DIR ? path.join(path.resolve(process.env.CTM_RENDER_OUTPUT_DIR), 'run-summary.json') : undefined,
  }]],
  testMatch: ['*.spec.js', 'scenarios/**/*.spec.js', 'soak/**/*.spec.js'],
  globalSetup: path.join(__dirname, 'helpers', 'global-setup.js'),
  globalTeardown: path.join(__dirname, 'helpers', 'global-teardown.js'),

  timeout: 60000,
  // A web-first assertion or expect.poll waits on its condition up to the per-test guard rather than
  // Playwright's 5 s default: a 5 s verdict expires under load before an async reconciliation lands,
  // while the per-test timeout still owns hangs.
  expect: { timeout: 60000 },
  // `timeout` above bounds ONE test body. It does not bound the run: a wedge in globalSetup, in a
  // fixture, in teardown or in the reporter is outside every per-test timer, and the runner then
  // lives forever (a wedged runner can burn a core and starve the primary's event loop; it may even
  // have lost its browsers and keep spinning with no test in flight). A rendering
  // run is minutes; anything past this ceiling is wedged, and Playwright aborts it so globalTeardown
  // still gets to kill the dev-server process group. `helpers/run-watchdog.js` backstops the case
  // this cannot reach — a spinning main thread that never fires its own timer.
  globalTimeout: resolveRenderGlobalTimeout(),
  // Single worker — all tests share one dev server, concurrent sessions interfere
  workers: 1,
  // Retries stay 0. A retry here silently
  // turned a pass-on-second-attempt into a green run, so flakiness in full-suite context
  // (e.g. focus-stealing tests after a long sequence) was never surfaced — only hidden.
  // The only sanctioned rerun is tools/test-render-lane.js's explicit `--last-failed` pass,
  // which records FLAKY evidence for the rerun the way the node runners do; a retry-only
  // pass is not a pass. `failOnFlakyTests` enforces that even if something re-enables
  // retries: a run whose only passing attempt was a retry exits non-zero.
  retries: 0,
  failOnFlakyTests: true,

  use: {
    viewport: { width: 1440, height: 900 },
    // WebGL needs GPU. SwiftShader keeps CI deterministic; CTM_RENDER_NATIVE_GPU=1
    // exercises the local GPU path for performance controls and visual bug hunting.
    launchOptions: resolveBrowserLaunchOptions({
      nativeGpu: useNativeGpu,
      platform: process.platform,
      executablePath,
      headed: process.argv.includes('--headed') || !!process.env.PWDEBUG,
    }),
    screenshot: 'only-on-failure',
    trace: traceMode,
  },

  // `smoke`: a curated, fast subset for the tight edit-test loop.
  // `full` inherits the root testMatch = everything, i.e. the single `chromium` project this
  // repo had before this change (only the name changed). Playwright runs every configured
  // project by default, so every pre-existing package.json script below that didn't already
  // target specific spec files now pins `--project=full` to preserve exactly one run per
  // test, not one run per project.
  //
  // Timing math for smoke (must complete well under the 20min globalTimeout above). The counts are
  // READ FROM THE CONFIG, never remembered — `node node_modules/.bin/playwright test --config
  // tests/rendering/playwright.config.js --project=smoke --list` prints the same total, so re-run it
  // (and re-do this arithmetic) whenever a spec file is added to or removed from `smoke`:
  //   31 spec files / 187 test() cases total (the hotkey-health banner adds 2; the sidebar done-fold
  //     adds 2; terminal-copy-oneline adds 3; the conv-composer spec adds 15 — the always-shows-and-queues
  //     cases plus one light/dark theme case; conv-scroll-during-resume adds 3):
  //     cell-validation.spec.js (11 — box-drawing, wide chars, FitAddon clip, snapshot
  //       restore through tab switch, table resize, 24-bit color, container dimensions),
  //     dpi-change.spec.js (1 — resize/DPI), column-reflow.spec.js (2 — resize/rewrap),
  //     synthetic-cc-truecolor.spec.js (1 — color), baseline-output.spec.js (2 — color chart +
  //     ANSI grid alignment), tui-redraw.spec.js (1 — basic render), scroll-sanctity.spec.js
  //     (4 — basic render/scroll), session-tab-status.spec.js (14 — basic render/status plus
  //     the inactive-tab title room),
  //     session-status-parity.spec.js (10 — the desktop/phone status-line parity cases),
  //     models-gateways.spec.js (10 — the Gateways page render; the session-usage page chips),
  //     hidden-render-storm.spec.js (6 — a hidden page holds exactly one coalesced
  //       tab-bar rAF callback and flushes it as one frame; a render storm and a WebSocket storm),
  //     new-session-modal-fit.spec.js (8 — Create
  //       stays on screen and below #topbar at 1280x720, 1440x900 and 390x844, plus the
  //       grid-column, folder-row and suggestion-list cases there).
  //     session-list-type-to-search.spec.js (5 — list-space typing reaches #recent-search;
  //       a session-row press — the already-active row and a different one — never hands the keys
  //       to the box; ⌘K / Escape / a sidebar <select> / anything outside the sidebar are untouched).
  //     relay-link-state.spec.js (5 — the phone composer's relay link-state banner),
  //     remote-link-quality-chip.spec.js (2 — the phone link-quality chip),
  //     mobile-screen-sheet.spec.js (12 — the phone-width slash/status sheet round trip),
  //     mobile-pending-echo.spec.js (3 — phone "Sent from phone" echo staleness),
  //     mobile-session-header-fit.spec.js (15 — phone session-header fit and the strip pill),
  //     mobile-prompt-card-toggle.spec.js (10 — the phone By-prompt turn toggle: a tap anywhere on
  //       the "You" prompt card folds/unfolds that turn like the ▶ chevron, while a drag-select of
  //       the prompt text and a scroll that started on the card are refused),
  //     mobile-slash-acceptance.spec.js (7 — the phone-slash acceptance walk at 390x844: the
  //       reopened-card / reloaded-phone lockout and the /status + /model row taps),
  //     phone-composer-row.spec.js (5 — the editor, the dictation mic and Send share one height and one centre
  //       line at 390x844, 375x667 and 844x390, and an empty status line costs no height).
  //     phone-show-less-dock.spec.js (11 — the expanded reply card's own Show less is a TAB of the card —
  //       its bottom edge docks on the jump cluster's Prev row and its left edge is the card's inner
  //       left, it hides 2.5 s after the last scroll while stuck, mid-card, and a scroll or a keyboard
  //       focus brings it back, at the card's foot it is in flow, nothing visible covers reply text at
  //       rest even with a table header on the dock line, the tap still collapses the card, and its
  //       tab style is not a jump pill; with no reader scroll at all the stuck dock hides after 2.5 s
  //       in portrait and again in landscape after the rotation re-seats the reader, a streamed DOM
  //       append keeps an idle-hidden dock hidden while a real scroll reveals it, and at 844x390 unread
  //       output shows Latest alone after idle — no Next; a repainted card's fresh Show less is hidden
  //       from its first frame while idle).
  //     phone-home-screen-hint.spec.js (10 — the one-time
  //       "Add to Home Screen" hint sits in the compact-landscape panel's 1fr spacer row at
  //       844x390 and 844x294 — inside column 1, intersecting neither the transcript shell nor the
  //       composer — its "Got it" is >= 44x44 and hit-testable, a tap hides it and
  //       sets the localStorage flag that keeps it hidden across a reload, the pure iOS-Safari /
  //       not-standalone / not-dismissed gate and the standalone/CriOS/desktop live states all keep it
  //       hidden, portrait 390x844/375x667 keep it display:none, and the un-clamped copy is not
  //       clipped at 844x390 while an overflowing card scrolls within its cell at 844x294 rather than
  //       growing a row).
  //     sidebar-worker-done-fold.spec.js (2 — a mixed worker group folds its finished kids behind one
  //       "N done" sub-toggle, and a failed finished worker stays visible while its done sibling folds).
  //     conv-composer.spec.js (15 — the docked composer at 1568x900 and 1440x900, the 700px
  //       actions-row wrap with no horizontal scroll, no PTY frame from a composer keypress, and
  //       focus moving only on a Conv toggle click; plus the slow-link step-aside, the queued row
  //       (badge "Queued", cancel, send-now, echo retires it), the ended line and the
  //       restore_deferred wait, and the queued row being theme-aware — light + dark, not a dark block
  //       in the light theme; plus the case where a Send while offline paints one queued row and the
  //       reconnect delivers it once, retiring the row, against the fake agent writing the provider
  //       transcript).
  //   187 tests x 60s per-test timeout x 1 attempt (retries:0 below, no full-suite retry
  //   masking) = 11220s, i.e. the SUM OF PER-TEST CAPS now exceeds the 20min globalTimeout
  //   that bounds the whole run (globalSetup/teardown included). That ceiling is a wedge
  //   detector, and real per-test time is a small fraction of the 60s cap — the modal-fit
  //   cases open one dialog and read boxes — so this stays worst-case math, not a run time.
  //   `smoke-image` adds 5 more tests (the @smoke-tagged attachment-shelf cases from
  //   terminal-image-attachments.spec.js) — 189 tests total across
  //   `npm run test:render:smoke` (which runs both `smoke` and `smoke-image`).
  projects: [
    {
      name: 'smoke',
      retries: 0,
      testMatch: [
        'scenarios/cell-validation.spec.js',
        'scenarios/dpi-change.spec.js',
        'scenarios/column-reflow.spec.js',
        'scenarios/synthetic-cc-truecolor.spec.js',
        'scenarios/baseline-output.spec.js',
        'scenarios/tui-redraw.spec.js',
        'scenarios/scroll-sanctity.spec.js',
        'scenarios/session-tab-status.spec.js',
        'scenarios/session-status-parity.spec.js',
        'scenarios/models-gateways.spec.js',
        'scenarios/hidden-render-storm.spec.js',
        // The new-session modal: the modal's Create button must stay inside the
        // viewport at 1280x720, 1440x900 and 390x844.
        'scenarios/new-session-modal-fit.spec.js',
        // Typing with the sidebar as the working surface reaches #recent-search;
        // a session-row click keeps the terminal (the regression this change avoids).
        'scenarios/session-list-type-to-search.spec.js',
        // The composer's relay link-state banner — the refusal until dismissed,
        // and the anti-goal proof that the xterm buffer gains no characters. Registered here (a gated
        // project) so a new ungated render spec never rises bin/render-ungated-lint.js's baseline.
        'scenarios/relay-link-state.spec.js',
        'scenarios/remote-link-quality-chip.spec.js',
        // The phone-width lane against a real dev pair whose PATH `claude` is
        // tests/fixtures/slash-command-agent/claude — a `/status` typed in the phone composer reaches
        // the PTY and the session survives the round trip. Registered here (a gated project) so it never
        // rises bin/render-ungated-lint.js's baseline; it boots nothing extra (the pair is this file's
        // own) and pays one pair restart.
        'scenarios/mobile-screen-sheet.spec.js',
        // The phone-width proof that a "Sent from phone" echo whose 240-char preview was cut
        // MID-TOKEN is not drawn once the transcript holds the real prompt (and is still drawn when the
        // prompt is genuinely queued). Registered here (a gated project) so the new render spec never
        // rises bin/render-ungated-lint.js's baseline; it stubs every phone API route it reaches.
        'scenarios/mobile-pending-echo.spec.js',
        // The header-fit and strip-pill cases split out of mobile-wake-banner.spec.js to keep
        // both files under the 1500-line cap. The source file was matched by no gated project (`full`
        // only), so the split's new file is registered here (a gated project) so it never rises
        // bin/render-ungated-lint.js's baseline; it stubs every phone API route it reaches via the
        // copied routeMobileApi fixture.
        'scenarios/mobile-session-header-fit.spec.js',
        // Phone By-prompt turn toggle: a tap ANYWHERE on the "You" prompt card folds/unfolds
        // that turn like the ▶ chevron, while a drag-select of the prompt text and a scroll that
        // started on the card are refused. Registered here (a gated project) so the new render spec
        // never rises bin/render-ungated-lint.js's baseline; it stubs every phone API route it reaches
        // through the shared phone-scroll-nav fixture.
        'scenarios/mobile-prompt-card-toggle.spec.js',
        'scenarios/mobile-slash-acceptance.spec.js',
        // The desktop Conv composer's "/" skill picker — stubbed autocomplete route, ~20 s;
        // gated so the ungated count holds.
        'scenarios/conv-composer-slash.spec.js',
        // The phone composer row — the editor, the dictation mic and Send share one height
        // (52 px portrait, 44 px in compact landscape) and one centre line, and an empty status line
        // costs no height. Registered here (a gated project) so the new render spec never rises
        // bin/render-ungated-lint.js's baseline; it stubs every phone API route it reaches.
        'scenarios/phone-composer-row.spec.js',
        // The expanded reply card's "Show less" is the card's own docked TAB — its bottom edge
        // on the jump cluster's Prev row, its left edge the card's inner left, hidden 2.5 s after the
        // last scroll while stuck mid-card. Registered here (a gated project) so the new render spec
        // never rises bin/render-ungated-lint.js's baseline; it stubs every phone API route it reaches.
        'scenarios/phone-show-less-dock.spec.js',
        // The one-time "Add to Home Screen" hint — it lives in the compact-landscape panel's
        // 1fr spacer row at 844x390/844x294 (inside column 1, off the transcript and the composer), is
        // display:none in portrait, shows ONLY for iOS Safari not-standalone while the dismissal flag is
        // unset, and hides for good on "Got it". Registered here (a gated project) so the new render spec
        // never rises bin/render-ungated-lint.js's baseline; it stubs every phone API route it reaches
        // via the copied routePhoneSession fixture.
        'scenarios/phone-home-screen-hint.spec.js',
        // The held-burst gate — a held burst of per-session draft-restore GETs must not starve the
        // capture's own image load, so a `screenshot-captured` frame still opens the annotate overlay
        // inside 5 s. Registered here (a gated project) so the new render spec never rises
        // bin/render-ungated-lint.js's baseline; it stubs every API and WebSocket route it reaches.
        'scenarios/screenshot-pickup-under-load.spec.js',
        // The hotkey-health banner — a broken hotkey shows ONE persistent line with a fix action,
        // and `ok`/`unsupported` show nothing. Registered here (a gated project) so the new render spec
        // never rises bin/render-ungated-lint.js's baseline; it stubs every API and WebSocket route
        // it reaches, including `/api/hotkey/status`.
        'scenarios/screenshot-hotkey-health-banner.spec.js',
        // The "N done" fold cases split out of sidebar-worker-nesting.spec.js to keep it under
        // the 1500-line cap. Registered here (a gated project) so the split never rises
        // bin/render-ungated-lint.js's baseline.
        'scenarios/sidebar-worker-done-fold.spec.js',
        // The Conv composer's docked layout, the 700px actions-row wrap, PTY isolation and the
        // focus-only-on-a-user-switch rule, driven against a synthetic .term-container (no provider
        // login). Registered here (a gated project) so the new render spec never rises
        // bin/render-ungated-lint.js's baseline.
        'conv-composer.spec.js',
        'scenarios/claude-altscreen-wheel-no-arrows.spec.js',
        // The REAL-gesture proof that Cmd/Ctrl+C over the owner's wrapped command goes through
        // the clean-copy ladder and yields one line (a real mouse drag + Meta/Control+C + the real
        // clipboard). Registered here (a gated project) so the new render spec never rises
        // bin/render-ungated-lint.js's baseline; it stubs no API and boots only the harness's own
        // dev server + a `/bin/bash` session.
        'scenarios/terminal-copy-oneline.spec.js',
        // With the Term/Conv toggle on Conv, switching sessions, a hash change and a reload must
        // keep rendering the conversation pane (the toggle, the view=conv URL and the pane must agree).
        // Registered here (a gated project) so the new render spec never rises
        // bin/render-ungated-lint.js's baseline.
        'scenarios/conv-view-sticky-session-switch.spec.js',
        // The resume lifecycle must not hide the Conv surface — a reader scrolls during
        // `loading`, keeps their anchor within 2 px when `ready` and a newer live turn arrive, and sees
        // the empty-cache loading state in the chrome. Registered here (a gated project) so the new
        // render spec never rises bin/render-ungated-lint.js's baseline; it answers its own history fetch
        // via the contract-v4 mock and spawns no provider session.
        'scenarios/conv-scroll-during-resume.spec.js',
      ],
      use: {
        browserName: 'chromium',
      },
    },
    {
      // `smoke-image`: the single one-paste attachment-shelf invariant test, isolated into
      // its own project so the commit gate can run just it (see tools/test-gate.sh) without
      // paying for the whole `smoke` project's wall time.
      name: 'smoke-image',
      retries: 0,
      testMatch: ['scenarios/terminal-image-attachments.spec.js'],
      grep: /@smoke/,
      use: {
        browserName: 'chromium',
      },
    },
    // One invocation of the curated gate selects these same-environment projects.
    // Separate project entries only scope the two selected tests by title; Playwright
    // runs globalSetup/globalTeardown once for the whole invocation.
    {
      name: 'curated',
      retries: 0,
      // `CURATED_PLAYWRIGHT_TEST_MATCH` (tools/curated-browser-membership.js) is the ONE source of
      // truth for this lane: the Conv-view specs (conversation-view-no-phantom-space.spec.js,
      // conversation-scroll-to-beginning.spec.js) and the turn-activity-strip browser proof
      // (scenarios/turn-activity-strip.spec.js) all live in that list. It is NOT
      // appended to inline here: tests-integration/test-gate-classes.test.js asserts this project's
      // testMatch, the shared membership list, and the gate's subtraction agree exactly, so the
      // spec must be added to the membership module, never just to this array.
      testMatch: [...CURATED_PLAYWRIGHT_TEST_MATCH],
      use: { browserName: 'chromium' },
    },
    {
      name: 'curated-latency-cat',
      retries: 0,
      testMatch: ['scenarios/state-sync-typing-latency.spec.js'],
      grep: /\(cat\)/,
      use: { browserName: 'chromium' },
    },
    {
      // `full` = the project formerly (and still, by content) named `chromium`: root
      // testMatch, unchanged behavior. Renamed so both projects are self-describing; every
      // pre-existing script below now pins `--project=full` to keep running exactly this.
      name: 'full',
      use: {
        browserName: 'chromium',
      },
    },
  ],

  // Soak tests: the npm script passes 'soak/' as a positional arg to playwright.
  // Increase timeout when SOAK_DURATION_MINUTES is set.
  //
  // globalTimeout MUST scale with it. A soak is legitimately allowed to run longer than the 20min
  // default ceiling, and leaving the ceiling fixed would abort a healthy soak partway through — the
  // ceiling exists to kill wedged runs, not slow ones. Give the run the per-test soak budget plus
  // the same slack, so it always exceeds the work it is bounding.
  ...(process.env.SOAK_DURATION_MINUTES ? {
    timeout: (parseInt(process.env.SOAK_DURATION_MINUTES) + 2) * 60000,
  } : {}),
});

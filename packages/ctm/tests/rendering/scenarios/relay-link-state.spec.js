// @ts-check
//
// The composer's relay LINK-STATE strip, in real Chromium.
//
// The scenario: one `relay-link-state` frame from the hub becomes ONE sentence about the transport
// inside the FOCUSED session's own `.session-toolbar` (NOT an in-pane band: a band would change
// the terminal's geometry and force a FitAddon refit + SIGWINCH), a refusal count becomes the red
// "not sent — retype" line and stays until dismissed, a Discard asks the hub (and only the hub's own
// `discardedKeys` frame confirms it), focus never leaves the terminal — and, the anti-goal, the xterm
// buffer gains NO characters from any frame AND the terminal's rows/cols never move.
//
// The sharp edge the second block pins: a held or refused payload is rendered as its
// LENGTH and its named keys, never as the typed characters, and the removed
// `#relay-link-state-notdelivered` node is gone from the DOM entirely.
//
// The third block's edge: mouse and focus reports are never counted and
// never named — the "N keys" the strip shows is the user's own key count, computed from the classified
// `held`/`refused` lists, and L5/L6 reuse the count the strip last DISPLAYED, never the hub's raw frame
// count (which counts a mouse frame as an entry).
//
// The frame is fed straight into the page's own dispatch entry point (`window.CTMRelayLinkState`,
// published by public/js/terminal/relay-link-state.js) rather than through a real hub→box pair, so the
// scenario is deterministic and needs no second machine. The strip renders for the FOCUSED session, so
// every session row is kept marked as relayed from MACHINE by a small page-side timer: the harness's
// own session frames rewrite `meta` as the test runs, and a rewrite would otherwise blank the label to
// "no machine" mid-assertion. The terminal under test is a quiet `/bin/cat` PTY, so its buffer holds
// nothing the frame could have drawn.
//
// Nothing here reaches the primary: the Playwright globalSetup leases an isolated dev-server port.

const { test, expect } = require('@playwright/test');
const {
  openCTM,
  installRenderIsolation,
  createSession,
  sendInput,
  waitForTerminalOutput,
  getTerminalText,
  getTerminalDimensions,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

const MACHINE = 'box-instance-one';
const MACHINE_NAME = 'Box A';
const STRIP = '#relay-link-state-banner';                 // kept on the strip so existing selectors keep working
const TEXT = `${STRIP} .relay-link-strip-text`;
const ACTION = `${STRIP} button.relay-link-strip-action`;
const REMOVED_DETAIL = '#relay-link-state-notdelivered';  // Folded into the sentence, node removed

/** Keep every session row relayed from MACHINE for the whole test (the strip is per focused session). */
async function markRelayed(page, extra = {}) {
  await page.evaluate(({ machine, name, more }) => {
    window.__relayKeep = () => {
      window._ctmState.sessions.forEach((s) => {
        s.meta = s.meta || {};
        s.meta.machine = machine;
        s.meta.machineName = name;
        Object.assign(s.meta, more);
      });
    };
    window.__relayKeep();
    window.__relayKeepTimer = setInterval(window.__relayKeep, 100);
  }, { machine: MACHINE, name: MACHINE_NAME, more: extra });
}

async function unmarkRelayed(page) {
  await page.evaluate(() => { clearInterval(window.__relayKeepTimer); }).catch(() => {});
}

/** Send one hub frame through the page's own dispatch entry point. */
async function frame(page, fields) {
  await page.evaluate(({ machine, fields: f }) => window.CTMRelayLinkState.handleMessage(Object.assign({ type: 'relay-link-state', machine }, f)), { machine: MACHINE, fields });
}

/** Focus the terminal under test and wait for its textarea to own focus (as a user click would). */
async function focusTerminal(page, sessionId) {
  await page.locator(`[id="term-${sessionId}"] .xterm-screen`).click();
  await page.waitForFunction((sid) => {
    const pane = document.getElementById(`term-${sid}`);
    const ta = pane && pane.querySelector('.xterm-helper-textarea');
    return !!ta && ta === document.activeElement;
  }, sessionId);
}

/**
 * The strip's own geometry: its HOST is the session's own `.session-toolbar` (which
 * single-pane view hoists onto the tab strip), it is never inside `.xterm` or a child of `document.body`,
 * and the terminal's own rows/cols are reported so the caller can prove they never moved.
 */
async function stripGeometry(page, sessionId) {
  return page.evaluate(({ sel, sid }) => {
    const strip = document.querySelector(sel);
    if (!strip) return { found: false };
    const host = strip.parentElement;
    const toolbar = strip.closest('.session-toolbar');
    const r = strip.getBoundingClientRect();
    const label = strip.querySelector('.relay-link-strip-text');
    const session = window._ctmState.sessions.get(sid);
    return {
      found: true,
      hostClass: host ? String(host.className || '') : null,
      hostId: host ? host.id : null,
      toolbarSessionId: toolbar ? toolbar.getAttribute('data-session-id') : null,
      insideXterm: !!strip.closest('.xterm'),
      inBody: strip.parentElement === document.body,
      hidden: getComputedStyle(strip).display === 'none',
      tone: strip.getAttribute('data-tone'),
      title: strip.getAttribute('title'),
      text: label ? label.textContent : null,
      rect: { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height },
      rows: session && session.term ? session.term.rows : 0,
      cols: session && session.term ? session.term.cols : 0,
    };
  }, { sel: STRIP, sid: sessionId });
}

/**
 * The ACTION button's rectangle vs `#toast-container`'s children and the viewport, plus the
 * strip's rectangle vs `.xterm-screen`. A toast covered the strip's right end and
 * its button, so this is the assertion that pins the fix.
 */
async function overlapGeometry(page, sessionId) {
  return page.evaluate(({ sel, actionSel, sid }) => {
    const inter = (a, b) => !(a.bottom <= b.top || b.bottom <= a.top || a.right <= b.left || b.right <= a.left);
    const toRect = (b) => ({ top: b.top, bottom: b.bottom, left: b.left, right: b.right });
    const strip = document.querySelector(sel);
    const btn = document.querySelector(actionSel);
    const pane = document.getElementById(`term-${sid}`);
    const screen = pane ? pane.querySelector('.xterm-screen') : null;
    const toasts = Array.from(document.querySelectorAll('#toast-container > *')).map((t) => {
      const b = t.getBoundingClientRect();
      return {
        cls: String(t.className || ''), pos: getComputedStyle(t).position, z: getComputedStyle(t).zIndex,
        top: b.top, bottom: b.bottom, left: b.left, right: b.right, w: b.width, h: b.height,
      };
    });
    const cont = document.getElementById('toast-container');
    const cb = cont ? cont.getBoundingClientRect() : null;
    const contRect = cb ? { top: cb.top, bottom: cb.bottom, left: cb.left, right: cb.right, pos: getComputedStyle(cont).position, display: getComputedStyle(cont).display, count: cont.childElementCount } : null;
    const sr = strip ? toRect(strip.getBoundingClientRect()) : null;
    const br = btn && getComputedStyle(btn).display !== 'none' ? toRect(btn.getBoundingClientRect()) : null;
    const scr = screen ? toRect(screen.getBoundingClientRect()) : null;
    return {
      stripRect: sr,
      actionRect: br,
      screenRect: scr,
      viewport: { w: window.innerWidth, h: window.innerHeight },
      toastCount: toasts.length,
      toasts,
      contRect,
      actionHitsToast: br ? toasts.some((t) => inter(br, t)) : false,
      stripHitsToast: sr ? toasts.some((t) => inter(sr, t)) : false,
      stripHitsScreen: (sr && scr) ? inter(sr, scr) : false,
      actionInViewport: br
        ? br.top >= -0.5 && br.left >= -0.5 && br.bottom <= window.innerHeight + 0.5 && br.right <= window.innerWidth + 0.5
        : null,
    };
  }, { sel: STRIP, actionSel: ACTION, sid: sessionId });
}

test.describe('relay link-state strip', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('L2 waiting → L3 refusal → dismiss: one sentence in the session toolbar, seconds ticking locally, nothing drawn into the terminal', async ({ page }) => {
    test.setTimeout(60000);

    // A quiet terminal: `/bin/cat` echoes what is typed and then produces nothing, so the buffer holds
    // no prompt and no spontaneous output — anything the frame drew would stand out.
    const sessionId = await createSession(page, '/bin/cat', [], { rows: 24, cols: 80 });
    await sendInput(page, 'STRIP-MARKER\n');
    await waitForTerminalOutput(page, 'STRIP-MARKER', { sessionId });
    await markRelayed(page);

    try {
      // L2: a silent frame with keys held for the viewed session -> the waiting sentence, yellow, Discard.
      await frame(page, { state: 'silent', silentForMs: 4200, heldKeys: 3 });
      await expect(page.locator(STRIP)).toBeVisible();
      await expect(page.locator(TEXT)).toHaveText(/^Box A not responding · [45]s · 3 keys waiting — sent in order when it reconnects$/);
      await expect(page.locator(STRIP)).toHaveAttribute('data-tone', 'warn');
      // The visible line can ellipsize in the toolbar, so title/aria-label carry the FULL sentence.
      await expect(page.locator(STRIP)).toHaveAttribute('title', /^Box A not responding · \d+s · 3 keys waiting — sent in order when it reconnects$/);
      await expect(page.locator(STRIP)).toHaveAttribute('aria-label', /^Box A not responding · \d+s · 3 keys waiting — sent in order when it reconnects$/);
      await expect(page.locator(ACTION)).toHaveText('Discard');

      // (d) the strip is a DESCENDANT of the session's own `.session-toolbar`.
      const geo = await stripGeometry(page, sessionId);
      expect(geo.toolbarSessionId).toBe(sessionId);
      expect(geo.insideXterm).toBe(false);
      expect(geo.inBody).toBe(false);

      // The seconds tick LOCALLY, with no second frame: the strip counts on from the hub's own reading.
      await expect(page.locator(TEXT)).toHaveText(/^Box A not responding · [5-9]s · 3 keys waiting — sent in order when it reconnects$/);

      // L3: the link closes with a refusal -> the red "retype" sentence and its Dismiss control.
      await frame(page, { state: 'closed', refusedKeys: 4, refusedReason: 'relay_link_lost' });
      await expect(page.locator(TEXT)).toHaveText('Link to Box A closed · 4 keys not sent — retype after it reconnects');
      await expect(page.locator(STRIP)).toHaveAttribute('data-tone', 'error');
      await expect(page.locator(ACTION)).toHaveText('Dismiss');

      // A later 'open' does NOT clear an undismissed refusal.
      await frame(page, { state: 'open', refusedKeys: 4, refusedReason: 'relay_link_lost' });
      await expect(page.locator(TEXT)).toHaveText('Link to Box A closed · 4 keys not sent — retype after it reconnects');

      // The machine label is the chip's own view, not the raw instance id.
      await expect(page.locator(TEXT)).not.toContainText(MACHINE);

      // Only the user's dismiss clears it — and an OPEN link then has nothing to say at all.
      await page.locator(ACTION).click();
      await expect(page.locator(STRIP)).toBeHidden();

      // Anti-goal: the xterm buffer gained NO characters from any frame — none of the strip's text is
      // in the terminal — and the strip is not inside the terminal element at all.
      const after = await getTerminalText(page, sessionId);
      for (const bad of ['keys not sent', 'keys waiting', 'not responding', 'retype', 'Discarded']) {
        expect(after).not.toContain(bad);
      }
      const inTerminal = await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        return !!(el && el.closest('.xterm'));
      }, STRIP);
      expect(inTerminal).toBe(false);

      // The separate not-delivered node is gone; the sentence folded it in.
      expect(await page.evaluate((sel) => document.querySelector(sel), REMOVED_DETAIL)).toBeNull();
    } finally {
      await unmarkRelayed(page);
    }
  });

  test('a held or refused payload renders as its LENGTH — the typed characters never reach the strip or the terminal', async ({ page }) => {
    test.setTimeout(60000);

    const sessionId = await createSession(page, '/bin/cat', [], { rows: 24, cols: 80 });
    await sendInput(page, 'HELD-MARKER\n');
    await waitForTerminalOutput(page, 'HELD-MARKER', { sessionId });
    await markRelayed(page);

    try {
      // A silent frame carrying the session's own held keys 'q','q','\r': the sentence carries the LENGTH
      // and the one named glyph, never the characters. The composition is the TAIL.
      await page.evaluate((machine) => window.CTMRelayLinkState.handleMessage({
        type: 'relay-link-state', machine, state: 'silent', silentForMs: 4000, heldKeys: 3, refusedKeys: 0, refusedReason: '',
        held: { sessionId: window._ctmState.activeTab, keys: [{ seq: 1, data: 'q' }, { seq: 2, data: 'q' }, { seq: 3, data: '\r' }], total: 3, truncated: false },
        heldExpiresInMs: 48000,
      }), MACHINE);
      await expect(page.locator(STRIP)).toBeVisible();
      await expect(page.locator(TEXT)).toHaveText(/^Box A not responding · \d+s · 3 keys waiting — sent in order when it reconnects \(\d+s left\) · 2 characters ⏎$/);

      // A refusal carrying text -> the not-sent sentence, again by LENGTH only, composition last.
      await page.evaluate((machine) => window.CTMRelayLinkState.handleMessage({
        type: 'relay-link-state', machine, state: 'closed', heldKeys: 0, refusedKeys: 2, refusedReason: 'relay_superseded',
        refused: { sessionId: window._ctmState.activeTab, keys: [{ seq: 9, data: 'z' }, { seq: 10, data: 'Z' }], total: 2, truncated: false },
      }), MACHINE);
      await expect(page.locator(TEXT)).toHaveText('2 keys not sent (newer input on Box A won) — retype · 2 characters');
      await expect(page.locator(ACTION)).toHaveText('Dismiss');

      // … and it stays until dismissed. Dismissing a refusal for a still-closed link leaves L1's own
      // transport line — and, crucially, NOT a "2 keys waiting — sent in order when it reconnects" claim
      // about keys the hub has already refused (never re-state a server fact the hub denied).
      await page.locator(ACTION).click();
      // L1's `seconds` is `silentSeconds()` — whole seconds elapsed since the hub's frame arrived
      // (public/js/terminal/relay-link-state.js:179, header :10-11 shows "· 12s"/"· 3s"), NOT a countdown
      // the dismissal restarts. The frame above landed at :255, so this line is already "· 1s"+ by the
      // time the click lands and pinning it to exactly "· 0s" only held while the dismissal beat the
      // first 1 s tick — the pinned release happened to pass in 3.0 s; slower, the assertion retries for
      // whole 60 s budget and fails (reproduced 3/3 at HEAD). The claim under test is the transport
      // SENTENCE — and that it is not a held/refused-keys claim (no "keys waiting" / "not sent") —
      // so bound the count, exactly as this file already does at :252 and :320.
      await expect(page.locator(TEXT)).toHaveText(/^Link to Box A closed — reconnecting · \d+s$/);
      await expect(page.locator(ACTION)).toBeHidden();

      // Anti-goal: neither the held characters nor the refused characters are anywhere near the
      // terminal, and the removed detail node is not in the document at all.
      const after = await getTerminalText(page, sessionId);
      for (const bad of ['qq', 'zZ', '2 characters', 'newer input', 'retype', 'held:', 'waiting']) {
        expect(after).not.toContain(bad);
      }
      expect(await page.evaluate((sel) => document.querySelector(sel), REMOVED_DETAIL)).toBeNull();
    } finally {
      await unmarkRelayed(page);
    }
  });

  test('Discard sends {type,id} ONCE, confirms on the hub frame, and focus stays in the terminal', async ({ page }) => {
    test.setTimeout(60000);

    const sessionId = await createSession(page, '/bin/cat', [], { rows: 24, cols: 80 });
    await sendInput(page, 'STRIP-DISCARD\n');
    await waitForTerminalOutput(page, 'STRIP-DISCARD', { sessionId });
    await markRelayed(page);
    await focusTerminal(page, sessionId);

    try {
      // Capture what the page would put on the wire (the adapter calls the page's own `send`).
      await page.evaluate(() => {
        window.__sent = [];
        window.__origSend = window.send;
        window.send = (msg) => { window.__sent.push(msg); };
      });

      // The run's held block is 4 owner keys ('a','b','c',⏎) plus 2 mouse reports. The hub's raw
      // `heldKeys` is 6 (it counts a mouse frame as an entry); the strip must show the CLASSIFIED count, 4.
      await page.evaluate((machine) => window.CTMRelayLinkState.handleMessage({
        type: 'relay-link-state', machine, state: 'silent', silentForMs: 4000, heldKeys: 6, refusedKeys: 0, refusedReason: '',
        held: {
          sessionId: window._ctmState.activeTab, total: 6, truncated: false,
          keys: [
            { seq: 1, data: 'a' }, { seq: 2, data: 'b' }, { seq: 3, data: 'c' }, { seq: 4, data: '\r' },
            { seq: 5, data: '\x1b[<0;10;10M' }, { seq: 6, data: '\x1b[<0;10;10m' },
          ],
        },
      }), MACHINE);
      await expect(page.locator(ACTION)).toHaveText('Discard');
      // (a) 3 characters + ⏎ = 4 keys; the two mouse reports are neither counted nor named.
      await expect(page.locator(TEXT)).toHaveText(/^Box A not responding · \d+s · 4 keys waiting — sent in order when it reconnects · 3 characters ⏎$/);
      await expect(page.locator(TEXT)).not.toContainText('mouse');

      await page.locator(ACTION).click();

      // The page ASKS the hub exactly once, and the button waits ("Discarding…", disabled) for the
      // hub's own confirmation — the page never edits the ledger itself.
      await expect(page.locator(ACTION)).toHaveText('Discarding…');
      await expect(page.locator(ACTION)).toBeDisabled();
      const sent = await page.evaluate(() => window.__sent);
      // Only the strip's own frame counts: the page's client-diag beacon also rides window.send on a click.
      expect(sent.filter((m) => m && m.type === 'relay-held-discard')).toEqual([{ type: 'relay-held-discard', id: await page.evaluate(() => window._ctmState.activeTab) }]);

      // The click never moves focus out of the terminal.
      await page.waitForFunction((sid) => {
        const pane = document.getElementById(`term-${sid}`);
        const ta = pane && pane.querySelector('.xterm-helper-textarea');
        return !!ta && ta === document.activeElement;
      }, sessionId);

      // L6 arrives only on the hub's `discardedKeys` frame — and (c) shows the DISPLAYED count, 4, not the
      // hub's raw frame count (the 6 entries, two of them mouse frames).
      await frame(page, { state: 'open', discardedKeys: 6 });
      await expect(page.locator(TEXT)).toHaveText('Discarded 4 waiting keys — nothing will be sent');
      await expect(page.locator(STRIP)).toHaveAttribute('data-tone', 'muted');
    } finally {
      await page.evaluate(() => { if (window.__origSend) window.send = window.__origSend; }).catch(() => {});
      await unmarkRelayed(page);
    }
  });

  test('the strip lives in the session toolbar and never resizes the terminal or hides behind a toast', async ({ page }) => {
    test.setTimeout(60000);

    const sessionId = await createSession(page, '/bin/cat', [], { rows: 24, cols: 80 });
    await sendInput(page, 'STRIP-GEOM\n');
    await waitForTerminalOutput(page, 'STRIP-GEOM', { sessionId });
    await markRelayed(page);

    try {
      const before = await getTerminalDimensions(page, sessionId);
      expect(before).toBeTruthy();

      await frame(page, { state: 'silent', silentForMs: 4000, heldKeys: 2 });
      await expect(page.locator(STRIP)).toBeVisible();

      const shown = await stripGeometry(page, sessionId);
      expect(shown.found).toBe(true);
      expect(shown.toolbarSessionId).toBe(sessionId);            // (d) a descendant of the session's own toolbar
      expect(shown.insideXterm).toBe(false);                     // Never inside .xterm
      expect(shown.inBody).toBe(false);                          // Never a child of document.body
      expect(shown.text).toMatch(/^Box A not responding · \d+s · 2 keys waiting — sent in order when it reconnects$/);

      // (e) showing the strip does not move or resize the terminal — the toolbar is chrome, and the
      // strip is not an in-pane band, so there is no FitAddon refit and no SIGWINCH to the box.
      expect(await getTerminalDimensions(page, sessionId)).toEqual(before);
      expect({ rows: shown.rows, cols: shown.cols }).toEqual(before);

      // The ACTION button never sits under a toast, and stays inside the viewport. The
      // strip itself never covers the xterm text area.
      const overlap = await overlapGeometry(page, sessionId);
      expect(overlap.actionInViewport).toBe(true);
      expect(overlap.actionHitsToast).toBe(false);
      expect(overlap.stripHitsScreen).toBe(false);

      // The tones are the theme's own tokens, so dark and light both render them.
      const dark = await page.evaluate((sel) => {
        document.documentElement.setAttribute('data-theme', 'dark');
        const s = getComputedStyle(document.querySelector(sel));
        return { border: s.borderTopColor, background: s.backgroundColor };
      }, STRIP);
      const light = await page.evaluate((sel) => {
        document.documentElement.setAttribute('data-theme', 'light');
        const s = getComputedStyle(document.querySelector(sel));
        return { border: s.borderTopColor, background: s.backgroundColor };
      }, STRIP);
      expect(dark.border).toMatch(/^rgb/);
      expect(light.border).toMatch(/^rgb/);
      expect(dark.border).not.toBe(light.border);               // the token resolves per theme, never a fallback
      await page.evaluate(() => { document.documentElement.setAttribute('data-theme', 'dark'); });

      // A confirming open frame has nothing to say, so the strip hides — and the terminal is untouched.
      await frame(page, { state: 'open', heldKeys: 0 });
      await expect(page.locator(STRIP)).toBeHidden();
      expect(await getTerminalDimensions(page, sessionId)).toEqual(before);
      const hidden = await stripGeometry(page, sessionId);
      expect(hidden.hidden).toBe(true);
      expect(hidden.inBody).toBe(false);                        // still never body
      expect(hidden.toolbarSessionId).toBe(sessionId);           // still the toolbar's descendant
      expect(await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        return !!(el && el.parentElement === document.body);
      }, STRIP)).toBe(false);
    } finally {
      await unmarkRelayed(page);
    }
  });

  test('the action button is not shrunk away and stays clear of a toast in the toolbar', async ({ page }) => {
    test.setTimeout(60000);

    const sessionId = await createSession(page, '/bin/cat', [], { rows: 24, cols: 80 });
    await sendInput(page, 'STRIP-TOAST\n');
    await waitForTerminalOutput(page, 'STRIP-TOAST', { sessionId });
    await markRelayed(page);

    try {
      // Raise a long toast in the page's own container — the "Working Directory Conflict" case.
      await page.evaluate(() => {
        const c = document.getElementById('toast-container');
        if (!c) return;
        const t = document.createElement('div');
        t.className = 'toast';
        t.textContent = 'Working Directory Conflict — this session is using a folder another session already holds.'.repeat(2);
        c.appendChild(t);
      });

      await frame(page, { state: 'silent', silentForMs: 4000, heldKeys: 3 });
      await expect(page.locator(STRIP)).toBeVisible();
      await expect(page.locator(ACTION)).toHaveText('Discard');

      const geo = await overlapGeometry(page, sessionId);
      expect(geo.actionInViewport, JSON.stringify(geo)).toBe(true);
      expect(geo.actionHitsToast, JSON.stringify(geo)).toBe(false);

      // The action button is never shrunk to nothing by a narrow toolbar: it keeps a real box.
      const box = await page.locator(ACTION).boundingBox();
      expect(box).toBeTruthy();
      expect(box.width).toBeGreaterThan(20);
      expect(box.height).toBeGreaterThan(8);
    } finally {
      await page.evaluate(() => {
        const c = document.getElementById('toast-container');
        if (c) c.replaceChildren();
      }).catch(() => {});
      await unmarkRelayed(page);
    }
  });
});

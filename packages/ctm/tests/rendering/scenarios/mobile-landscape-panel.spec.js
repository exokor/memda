// @ts-check
'use strict';

// Browser proof for the phone landscape SIDE PANEL (compact landscape): every piece of chrome lives in a
// LEFT panel column with the transcript filling the right column at full height, and the fixed jump
// cluster docks inside the transcript shell. Portrait is untouched; nothing here moves the DOM or calls
// the module (CSS only, asserted through the phone test hook and CDP safe-area emulation).
//
// Split out of mobile-landscape.spec.js (file-size-lint 1500); the shared fixture is
// ../helpers/phone-landscape-fixture.js and this file is registered in tools/curated-browser-membership.js
// so it is gated exactly like its parent.
//
// No screenshots are written (the harness writes none), so the spec puts nothing in the repo tree.

const { test, expect } = require('@playwright/test');
const { getBaseURL, installRenderIsolation } = require('../helpers/terminal-helpers');
const {
  VIEWPORT, openTranscript, frame, nav, rectOf, intersects,
} = require('../helpers/phone-scroll-nav-fixture');
const {
  PORTRAIT, LANDSCAPE, SESSION_WRAP, PORTRAIT_BANDS, routePhoneSession, showStrip, hideStrip, showStatusLine,
  clearStatusLine, contentShare, expectSegmentsSingleLine, bandRects, setTimelineMode, showBand,
  showNoticeBand,
} = require('../helpers/phone-landscape-fixture');

installRenderIsolation(test);
test.use({ viewport: VIEWPORT, hasTouch: true, isMobile: true, deviceScaleFactor: 1 });

test.describe('phone compact landscape — the side panel', () => {
  // The real Dynamic-Island-landscape safe-area insets are 59/59/21 (top 0); CDP
  // `Emulation.setSafeAreaInsetsOverride` feeds env(safe-area-inset-*).

  const INSETS = { top: 0, right: 59, bottom: 21, left: 59 };

  /** Apply the safe-area insets through CDP and prove they reached env(). */
  async function emulateInsets(page, insets = INSETS) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets });
    await frame(page);
    const got = await page.evaluate(() => {
      const probe = document.createElement('div');
      probe.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;'
        + 'padding:env(safe-area-inset-top) env(safe-area-inset-right)'
        + ' env(safe-area-inset-bottom) env(safe-area-inset-left)';
      document.body.appendChild(probe);
      const cs = getComputedStyle(probe);
      const out = {
        top: parseFloat(cs.paddingTop) || 0, right: parseFloat(cs.paddingRight) || 0,
        bottom: parseFloat(cs.paddingBottom) || 0, left: parseFloat(cs.paddingLeft) || 0,
      };
      probe.remove();
      return out;
    });
    // The emulated insets are the precondition, so prove them before any geometry.
    expect(got, 'the emulated safe-area insets reached env()').toEqual(insets);
  }

  /** Panel/shell/scroller boxes in viewport coords, plus the panel column width. */
  function panelShell(page) {
    return page.evaluate(() => {
      const rect = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
      };
      const view = document.getElementById('detail-view');
      const shell = document.querySelector('#detail-view > .detail-timeline-shell');
      const vcs = view ? getComputedStyle(view) : null;
      const scs = shell ? getComputedStyle(shell) : null;
      return {
        viewport: { width: window.innerWidth, height: window.innerHeight },
        view: rect(view),
        viewPadLeft: vcs ? parseFloat(vcs.paddingLeft) || 0 : 0,
        viewPadRight: vcs ? parseFloat(vcs.paddingRight) || 0 : 0,
        columns: vcs ? vcs.gridTemplateColumns : '',
        shell: rect(shell),
        shellPadRight: scs ? parseFloat(scs.paddingRight) || 0 : 0,
        messages: rect(document.getElementById('detail-messages')),
        composer: rect(document.getElementById('detail-composer')),
      };
    });
  }

  /** Visible direct grid children of #detail-view except the shell — i.e. the panel column. */
  function panelChildren(page) {
    return page.evaluate(() => {
      const view = document.getElementById('detail-view');
      const out = [];
      for (const el of view.children) {
        if (el.classList.contains('detail-timeline-shell') || el.classList.contains('file-picker-input')) continue;
        const cs = getComputedStyle(el);
        if (cs.display === 'none') continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;
        out.push({
          id: el.id || el.className, column: cs.gridColumn,
          top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height,
        });
      }
      return out;
    });
  }

  /** Every text-node rect under #detail-view (no text in either 59 px gutter). */
  function textRects(page) {
    return page.evaluate(() => {
      const view = document.getElementById('detail-view');
      const walker = document.createTreeWalker(view, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      const out = [];
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (!node.nodeValue || !node.nodeValue.trim()) continue;
        range.selectNodeContents(node);
        for (const r of range.getClientRects()) {
          if (r.width <= 0 && r.height <= 0) continue;
          out.push({ left: r.left, right: r.right, top: r.top, bottom: r.bottom, text: node.nodeValue.trim().slice(0, 40) });
        }
      }
      return out;
    });
  }

  /** Visibility + the >= 44x44 floor + hit-testability at the centre for one control. */
  function controlBox(page, selector) {
    return page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return {
        top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height,
        display: cs.display, visibility: cs.visibility,
        hits: !!hit && (hit === el || el.contains(hit)),
      };
    }, selector);
  }

  // Every control the panel keeps reachable with one tap, without scrolling.
  const PANEL_CONTROLS = [
    '#detail-back',
    '#detail-meta-toggle',
    '#detail-timeline-toggle [data-timeline-mode="conversation"]',
    '#detail-timeline-toggle [data-timeline-mode="normal"]',
    '#detail-input',
    '#detail-send',
  ];

  /** For one viewport. */
  async function expectPanelControls(page, label) {
    for (const sel of PANEL_CONTROLS) {
      const box = await controlBox(page, sel);
      expect(box, `${label}: ${sel} present`).not.toBeNull();
      expect(box.display, `${label}: ${sel} is rendered`).not.toBe('none');
      expect(box.width, `${label}: ${sel} width ${box.width} >= 44`).toBeGreaterThanOrEqual(44 - 0.5);
      expect(box.height, `${label}: ${sel} height ${box.height} >= 44`).toBeGreaterThanOrEqual(44 - 0.5);
      expect(box.hits, `${label}: ${sel} hit-testable at its centre`).toBe(true);
    }
  }

  /** For one viewport: no panel child crosses the shell, and no text sits in a 59 px gutter. */
  async function expectPanelIsolation(page, label, innerWidth) {
    const g = await panelShell(page);
    for (const child of await panelChildren(page)) {
      expect(intersects(child, g.shell), `${label}: panel child ${child.id} must not intersect the shell`).toBe(false);
    }
    for (const t of await textRects(page)) {
      expect(t.left, `${label}: text "${t.text}" left ${t.left} >= ${INSETS.left}`).toBeGreaterThanOrEqual(INSETS.left - 0.5);
      expect(t.right, `${label}: text "${t.text}" right ${t.right} <= ${innerWidth - INSETS.right}`)
        .toBeLessThanOrEqual(innerWidth - INSETS.right + 0.5);
    }
  }

  test('at 844x390 and 844x294 (insets 59/59/21, unfocused) the transcript keeps >= 97% of the height', async ({ page }) => {
    await routePhoneSession(page, SESSION_WRAP);
    await openTranscript(page, SESSION_WRAP);
    for (const vp of [{ width: 844, height: 390 }, { width: 844, height: 294 }]) {
      await page.setViewportSize(vp);
      await emulateInsets(page);
      await hideStrip(page);
      await clearStatusLine(page);
      await frame(page);
      const share = await contentShare(page);
      expect(share, `${vp.width}x${vp.height}: scroller share ${share} >= 0.97`).toBeGreaterThanOrEqual(0.97);
      const g = await panelShell(page);
      expect(
        g.messages.height,
        `${vp.width}x${vp.height}: the scroller is the full viewport height`,
      ).toBeGreaterThanOrEqual(vp.height - 1);
    }
  });

  test('at 844x390 every panel child stays left of the shell and no text sits in a 59px gutter', async ({ page }) => {
    await routePhoneSession(page, SESSION_WRAP);
    await openTranscript(page, SESSION_WRAP);
    await page.setViewportSize(LANDSCAPE);
    await emulateInsets(page);
    await showStrip(page);
    await showStatusLine(page);
    await frame(page);
    await expectPanelIsolation(page, 'panel isolation', 844);
  });

  test('back, meta toggle, By prompt, Full log, editor and send are >= 44x44 and hit-testable at 844x390 and 844x294', async ({ page }) => {
    await routePhoneSession(page, SESSION_WRAP);
    await openTranscript(page, SESSION_WRAP);
    for (const vp of [{ width: 844, height: 390 }, { width: 844, height: 294 }]) {
      await page.setViewportSize(vp);
      await emulateInsets(page);
      await frame(page);
      await expectPanelControls(page, `controls ${vp.width}x${vp.height}`);

      // An EMPTY editor is exactly the 44 px floor here — the hint is the one-line
      // ellipsis landscape.css paints it as (`:empty::before`); before that rule the
      // wrapping hint made the same editor 59 px at 844x390 and 81 px at 667x375. Typed text still
      // wraps and grows upward (the cap pins the max), so only the empty case is exactly 44.
      const editor = await controlBox(page, '#detail-composer .composer-editor');
      const empty = await page.evaluate(
        () => (document.querySelector('#detail-composer .composer-editor')?.textContent || '').length === 0,
      );
      expect(empty, `${vp.width}x${vp.height}: the editor is empty (the 44 px case is the empty one)`).toBe(true);
      expect(
        Math.abs(editor.height - 44),
        `${vp.width}x${vp.height}: the empty editor is 44 +/- 0.5 px (got ${editor.height})`,
      ).toBeLessThanOrEqual(0.5);
    }
  });

  test('with the composer focused it spans both columns and the shell ends above it', async ({ page }) => {
    await routePhoneSession(page, SESSION_WRAP);
    await openTranscript(page, SESSION_WRAP);
    await page.setViewportSize(LANDSCAPE);
    await emulateInsets(page);
    await frame(page);

    const panel = await panelShell(page);
    const panelW = panel.shell.left - panel.view.left - panel.viewPadLeft;

    await page.locator('#detail-input').focus();
    await frame(page);
    const g = await panelShell(page);
    const minWidth = 0.9 * (844 - 118);
    expect(g.composer.width, `focused composer width ${g.composer.width} >= ${minWidth}`).toBeGreaterThanOrEqual(minWidth);
    expect(
      g.shell.bottom,
      `shell bottom ${g.shell.bottom} <= composer top ${g.composer.top}`,
    ).toBeLessThanOrEqual(g.composer.top + 0.5);

    // Blur returns the composer to the panel column — its width falls back to the panel.
    await page.evaluate(() => { if (document.activeElement) document.activeElement.blur(); });
    await frame(page);
    const g2 = await panelShell(page);
    expect(g2.composer.width, `the composer returns to the panel column on blur (<= ${panelW + 1})`).toBeLessThanOrEqual(panelW + 1);
  });

  test('the jump cluster docks inside the transcript shell, its right edge the shell content right - 12', async ({ page }) => {
    await routePhoneSession(page, SESSION_WRAP);
    await openTranscript(page, SESSION_WRAP);
    await page.setViewportSize(LANDSCAPE);
    await emulateInsets(page);
    await frame(page);

    // Reveal the cluster the module's own way: a reader scroll over the transcript (not the panel).
    await page.mouse.move(600, 200);
    await page.mouse.wheel(0, -300);
    await frame(page);
    await expect(nav(page)).toBeVisible();

    const g = await panelShell(page);
    const cluster = await rectOf(page, '.scroll-nav');
    const contentRight = g.shell.right - g.shellPadRight;
    expect(
      Math.abs(cluster.right - (contentRight - 12)),
      `cluster.right ${cluster.right} = shell content right ${contentRight} - 12`,
    ).toBeLessThanOrEqual(1);
    expect(cluster.left, 'the cluster is inside the shell (left)').toBeGreaterThanOrEqual(g.shell.left - 0.5);
    expect(cluster.right, 'the cluster is inside the shell (right)').toBeLessThanOrEqual(g.shell.right + 0.5);
    expect(cluster.top, 'the cluster is inside the shell (top)').toBeGreaterThanOrEqual(g.shell.top - 0.5);
    expect(cluster.bottom, 'the cluster is inside the shell (bottom)').toBeLessThanOrEqual(g.shell.bottom + 0.5);
  });

  test('at 667x375 the panel is 240px and the gutter and control rules hold', async ({ page }) => {
    await routePhoneSession(page, SESSION_WRAP);
    await openTranscript(page, SESSION_WRAP);
    await page.setViewportSize({ width: 667, height: 375 });
    await emulateInsets(page);
    await showStrip(page);
    await showStatusLine(page);
    await frame(page);

    const g = await panelShell(page);
    const panelW = g.shell.left - g.view.left - g.viewPadLeft;
    expect(panelW, `the panel column is 240px at 667 wide (got ${panelW})`).toBeGreaterThanOrEqual(239.5);
    expect(panelW, `the panel column is 240px at 667 wide (got ${panelW})`).toBeLessThanOrEqual(240.5);
    await expectPanelIsolation(page, 'panel isolation', 667);
    await expectPanelControls(page, 'panel controls');
  });

  test('portrait band geometry is unchanged, and #review-view keeps its flex layout', async ({ page }) => {
    await routePhoneSession(page, SESSION_WRAP);
    await openTranscript(page, SESSION_WRAP);
    // Portrait, no strip, empty status — the BEFORE state.
    await page.setViewportSize(PORTRAIT);
    await hideStrip(page);
    await clearStatusLine(page);
    await frame(page);

    const bands = await bandRects(page);
    for (const [sel, expected] of Object.entries(PORTRAIT_BANDS)) {
      expect(bands[sel], `${sel} present`).not.toBeNull();
      expect(bands[sel], `${sel} (portrait geometry must not move)`).toEqual(expected);
    }

    // The compact grid is scoped to #detail-view by ID; #review-view shares `.detail-view` but keeps
    // its own display. Assert it is still `none` (inactive) at 844x390, and that with `.active` it is
    // `flex`, never `grid`.
    const review = await page.evaluate(() => {
      const el = document.getElementById('review-view');
      const inactive = getComputedStyle(el).display;
      el.classList.add('active');
      const active = getComputedStyle(el).display;
      el.classList.remove('active');
      return { inactive, active };
    });
    await page.setViewportSize(LANDSCAPE);
    await frame(page);
    const reviewLandscape = await page.evaluate(() => {
      const el = document.getElementById('review-view');
      const inactive = getComputedStyle(el).display;
      el.classList.add('active');
      const active = getComputedStyle(el).display;
      el.classList.remove('active');
      return { inactive, active };
    });
    expect(reviewLandscape).toEqual(review);
    expect(reviewLandscape.active, '#review-view keeps its flex layout under compact height').toBe('flex');
    expect(reviewLandscape.inactive).toBe('none');
  });

  // The editor's portrait cap
  // and its re-size on rotate are unchanged by this work — kept here, renamed so the labels
  // read as intended.
  test('a composer grown to max in portrait is re-sized to <= 34% of the new viewport on rotate', async ({ page }) => {
    await routePhoneSession(page, SESSION_WRAP);
    await openTranscript(page, SESSION_WRAP);

    // Grow the editor to its portrait cap: many lines, then one input event (the app's own sizing path).
    await page.evaluate(() => {
      const el = document.getElementById('detail-input');
      el.textContent = Array.from({ length: 30 }, (_, i) => `line ${i + 1} of a very long mobile reply`).join('\n');
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await frame(page);
    const grown = await rectOf(page, '#detail-input');
    expect(grown.height, 'the editor grew past one line in portrait').toBeGreaterThan(60);

    await page.setViewportSize(LANDSCAPE);
    await frame(page);
    const rotated = await rectOf(page, '#detail-input');
    const cap = await page.evaluate(() => Math.round(window.innerHeight * 0.34));
    expect(rotated.height, `editor height ${rotated.height} <= round(390*0.34)=${cap}`).toBeLessThanOrEqual(cap);
  });

  // The view switch is
  // now a full-panel-width row (row 2 of the panel), but its two segments still switch the timeline
  // mode, stay >= 44 px and stay one line — renamed to match the on-screen labels.
  test('the folded-header segments switch the timeline mode at 844x390', async ({ page }) => {
    await routePhoneSession(page, SESSION_WRAP);
    await openTranscript(page, SESSION_WRAP);
    await page.setViewportSize(LANDSCAPE);
    await frame(page);

    await page.locator('#detail-timeline-toggle [data-timeline-mode="normal"]').click();
    await expect(page.locator('#detail-messages')).toHaveAttribute('data-timeline-mode', 'normal');
    await expect(page.locator('#detail-messages .message-row, #detail-messages .review-msg').first()).toBeVisible();

    await page.locator('#detail-timeline-toggle [data-timeline-mode="conversation"]').click();
    await expect(page.locator('#detail-messages')).toHaveAttribute('data-timeline-mode', 'conversation');
    await expect(page.locator('#detail-messages .prompt-turn').first()).toBeVisible();

    // Both segments stay on screen after the switch (the header does not grow).
    for (const mode of ['conversation', 'normal']) {
      const r = await rectOf(page, `#detail-timeline-toggle [data-timeline-mode="${mode}"]`);
      expect(r.height, `${mode} segment >= 44px`).toBeGreaterThanOrEqual(44 - 0.5);
    }

    // Each segment label is ONE line, both in the bare rail and with the strip shown (which sizes
    // the rail). A wrapped label ("By prompt" on two lines) fails here.
    await hideStrip(page);
    await frame(page);
    await expectSegmentsSingleLine(page, 'bare');
    await showStrip(page);
    await frame(page);
    await expectSegmentsSingleLine(page, 'strip');
  });

  // The manifest
  // declares "orientation": "any" (iOS ignores the member — MDN compat — Android honours it). The
  // reading-anchor rotation tests and tests/phone-reading-anchor.test.js are unchanged by
  // this work and run with the rest of the suite.
  test('manifest.json declares orientation "any"', async ({ page }) => {
    const res = await page.request.get(`${getBaseURL()}/m/manifest.json`);
    expect(res.status(), '/m/manifest.json is served').toBe(200);
    const manifest = await res.json();
    expect(manifest.orientation, 'manifest orientation').toBe('any');
  });

  // In this degraded state, at both sizes:
  // the panel is OVER-SUBSCRIBED — the screen strip, the answer alert AND the session-control
  // band are all on screen at 844x294 (the degraded shot) and 667x375 (iPhone SE landscape) — and
  // still behaves. The row sizing makes the four protected rows (header, view switch, strip, composer)
  // `max-content` and the six bands `minmax(0, auto)`, so the shortage lands on the bands, each of which
  // scrolls inside itself instead of painting over a neighbour (a collapsed band's box is exactly 0 px:
  // its block padding and border are gone in this query). Asserted, in the owner's priority order:
  //   (1) the protected rows are never clipped (`scrollHeight <= clientHeight`) and the strip keeps its
  //       44 px one-line floor;
  //   (2) no two visible column-1 children's rects overlap (0.5 px tolerance, hairlines included) —
  //       (no control overlaps text);
  //   (3) every one-tap control is hit-testable at its centre via elementFromPoint: Back, the meta
  //       toggle ("By prompt" / path), both view-switch segments, the strip's Open, the editor and Send;
  //   (4) every visible band is either fully shown or has `overflow-y: auto|scroll` (never painted over).
  //
  // Three more assertions cover the same two cases (no new declarations), after the review
  // measured three defects in the earlier shots:
  //   (5) an EMPTY composer editor is exactly 44 px — the hint must not wrap it (landscape.css's
  //       `:empty::before` rule);
  //   (6) every visible label is whole: `scrollWidth <= clientWidth` AND its own rect inside its
  //       clipping ancestor's box (a label that is ellipsised is still a clipped label — the earlier
  //       one-line `white-space: nowrap` copy painted 5.7 px past its column at 844x390 and 36 px past
  //       it at 667x375, the "Asleep" -> "Asl" defect);
  //   (7) nothing is scrolled out of the top: `#detail-view` and every column-1 ancestor have
  //       `scrollTop === 0` and Back's rect top is >= 0 — the "cut header" the stale shot showed.
  // The band is rendered by the app's own notice renderer (`showNoticeBand` →
  // `CTMSessionChrome.applyNotice`), so (6) measures the real DOM wake-status.js draws, not a
  // hand-rolled imitation of it.
  for (const vp of [{ width: 844, height: 294 }, { width: 667, height: 375 }]) {
    test(`at ${vp.width}x${vp.height} the over-subscribed panel keeps every control reachable`, async ({ page }) => {
      await routePhoneSession(page, SESSION_WRAP);
      await openTranscript(page, SESSION_WRAP);
      await page.setViewportSize(vp);
      await emulateInsets(page);
      await showStrip(page);
      await showStatusLine(page);
      await showBand(page, 'detail-alert', '<p class="detail-alert-body">The agent is waiting for your answer.</p>');
      await showNoticeBand(page);
      await frame(page);

      const geo = await page.evaluate(() => {
        const view = document.getElementById('detail-view');
        const box = (el) => {
          const r = el.getBoundingClientRect();
          return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
        };
        // (1) the protected rows — the header (both lines), the view switch, the strip and the composer.
        const protectedRows = {
          topbar: document.querySelector('#detail-view > .detail-topbar'),
          toggle: document.getElementById('detail-timeline-toggle'),
          strip: document.getElementById('phone-screen-banner'),
          composer: document.getElementById('detail-composer'),
        };
        const chrome = [];
        for (const [name, el] of Object.entries(protectedRows)) {
          if (!el || el.hidden || getComputedStyle(el).display === 'none') { chrome.push({ name, missing: true }); continue; }
          chrome.push({
            name,
            height: box(el).height,
            scrollHeight: el.scrollHeight,
            clientHeight: el.clientHeight,
            clipped: el.scrollHeight > el.clientHeight + 0.5,
          });
        }
        // (2) the panel column's visible children: no pair may overlap (the two off-screen
        // `.file-picker-input` nodes are `position: fixed; opacity: 0` helpers, not panel chrome, so the
        // paints-something check keeps them out the way the probe's class filter did).
        const paints = (el) => {
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden') return false;
          if (el.checkVisibility) return el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
          return cs.opacity !== '0';
        };
        const kids = [...view.children]
          .filter((el) => paints(el) && getComputedStyle(el).gridColumnStart === '1')
          .map((el) => ({ id: el.id || el.className, r: el.getBoundingClientRect() }));
        const overlaps = [];
        for (let i = 0; i < kids.length; i += 1) {
          for (let j = i + 1; j < kids.length; j += 1) {
            const a = kids[i].r; const b = kids[j].r;
            const vertical = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
            const horizontal = Math.min(a.right, b.right) - Math.max(a.left, b.left);
            if (vertical > 0.5 && horizontal > 0.5) {
              overlaps.push([kids[i].id, kids[j].id, +vertical.toFixed(2)]);
            }
          }
        }
        // (3) one-tap reachability, hit-tested at each control's centre.
        const controls = {
          back: '#detail-back',
          metaToggle: '#detail-meta-toggle',
          byPrompt: '#detail-timeline-toggle [data-timeline-mode="conversation"]',
          fullLog: '#detail-timeline-toggle [data-timeline-mode="normal"]',
          stripOpen: '#phone-screen-banner-open',
          editor: '#detail-input',
          send: '#detail-send',
        };
        const hits = [];
        for (const [name, sel] of Object.entries(controls)) {
          const el = document.querySelector(sel);
          if (!el || el.hidden || getComputedStyle(el).display === 'none') { hits.push({ name, missing: true }); continue; }
          const r = el.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          hits.push({
            name,
            ok: !!hit && (hit === el || el.contains(hit)),
            height: r.height,
            hit: hit ? (hit.id || hit.className || hit.tagName) : null,
            centre: [+(r.top + r.height / 2).toFixed(1), +(r.left + r.width / 2).toFixed(1)],
          });
        }
        // (5) the empty composer editor: the hint must not wrap it past the 44 px floor.
        const editorEl = document.querySelector('#detail-composer .composer-editor');
        const editor = editorEl ? {
          height: box(editorEl).height,
          scrollHeight: editorEl.scrollHeight,
          clientHeight: editorEl.clientHeight,
          empty: editorEl.textContent.length === 0,
        } : null;
        // (6) every visible label: no horizontal overflow, and its own rect inside its
        // nearest clipping ancestor's box — a label that is ellipsised is still a clipped label.
        const paintsCheck = paints;
        const clipAncestor = (el) => {
          for (let n = el.parentElement; n && n !== view; n = n.parentElement) {
            if (getComputedStyle(n).overflowX !== 'visible') return n;
          }
          return view;
        };
        const labels = [];
        for (const sel of ['.phone-notice-title', '.phone-notice-detail', '.phone-notice-status', '.phone-notice-note', '.control-copy strong', '.control-copy span']) {
          for (const el of view.querySelectorAll(sel)) {
            const text = (el.textContent || '').trim();
            const r = el.getBoundingClientRect();
            if (!paintsCheck(el) || r.width === 0 || r.height === 0 || !text) continue;
            const clip = clipAncestor(el);
            const cr = clip.getBoundingClientRect();
            labels.push({
              sel,
              text: text.slice(0, 40),
              scrollWidth: el.scrollWidth,
              clientWidth: el.clientWidth,
              overflow: el.scrollWidth - el.clientWidth,
              clip: clip.id || clip.className,
              inside: r.left >= cr.left - 0.5 && r.right <= cr.right + 0.5,
            });
          }
        }
        // (7) the panel is not scrolled: #detail-view and Back's own column-1 ancestor chain are at 0.
        const backEl = document.getElementById('detail-back');
        const scrollChain = [];
        for (let n = backEl; n && n !== document.body; n = n.parentElement) {
          scrollChain.push({ id: n.id || n.className, scrollTop: n.scrollTop, scrollHeight: n.scrollHeight, clientHeight: n.clientHeight });
        }
        const scroll = {
          view: view.scrollTop,
          backTop: box(backEl).top,
          chain: scrollChain,
        };
        // (4) every visible band: fully shown, or a scroll container (never painted over a neighbour).
        const bands = [];
        for (const id of ['detail-fold', 'detail-alert', 'program-grant-cards', 'detail-controls', 'detail-live-paused', 'detail-tunnel-economy']) {
          const el = document.getElementById(id);
          if (!el || el.hidden || getComputedStyle(el).display === 'none') { bands.push({ id, hidden: true, ok: true }); continue; }
          const cs = getComputedStyle(el);
          const fullyShown = el.scrollHeight <= el.clientHeight + 0.5;
          const scrolls = cs.overflowY === 'auto' || cs.overflowY === 'scroll';
          bands.push({
            id, hidden: false, fullyShown, overflowY: cs.overflowY,
            height: box(el).height, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight,
            ok: fullyShown || scrolls,
          });
        }
        return { viewport: { width: window.innerWidth, height: window.innerHeight }, chrome, overlaps, hits, bands, editor, labels, scroll };
      });

      // (1) the protected rows keep their full content height.
      for (const row of geo.chrome) {
        expect(row.missing, `${row.name} is on screen`).not.toBe(true);
        expect(row.clipped, `${row.name} is not clipped (scrollHeight ${row.scrollHeight} <= clientHeight ${row.clientHeight})`).toBe(false);
      }
      const strip = geo.chrome.find((r) => r.name === 'strip');
      expect(strip.height, `the strip keeps its one-line 44 px height (${strip.height})`).toBeGreaterThanOrEqual(44);
      const topbar = geo.chrome.find((r) => r.name === 'topbar');
      expect(topbar.height, `the header keeps both 44 px lines (${topbar.height})`).toBeGreaterThanOrEqual(89);
      // (2) no overlap inside the panel column.
      expect(geo.overlaps, `no two visible panel children overlap (${JSON.stringify(geo.overlaps)})`).toEqual([]);
      // (3) every one-tap control is hit-testable at its centre.
      for (const h of geo.hits) {
        expect(h.missing, `${h.name} is on screen`).not.toBe(true);
        expect(h.ok, `${h.name} is hit-testable at its centre ${JSON.stringify(h.centre)} (got ${h.hit})`).toBe(true);
      }
      // (4) every visible band is fully shown or scrolls inside itself.
      for (const b of geo.bands) {
        expect(b.ok, `${b.id} is fully shown or scrolls (${JSON.stringify(b)})`).toBe(true);
      }
      // (5) an empty editor is exactly the 44 px floor — the hint never wraps it.
      expect(geo.editor, 'the composer editor is present').not.toBeNull();
      expect(geo.editor.empty, 'the editor is empty (the 44 px case is the empty one)').toBe(true);
      expect(
        Math.abs(geo.editor.height - 44),
        `the empty editor is 44 +/- 0.5 px (got ${geo.editor.height})`,
      ).toBeLessThanOrEqual(0.5);
      // (6) every visible label is whole — no horizontal overflow, and inside the box that
      // would clip it. The earlier one-line copy failed this at both viewports ("Asleep on box_abc"
      // painted 5.7 px past its column at 844x390 and 36 px past it at 667x375).
      expect(geo.labels.length, 'the panel shows at least one label to check').toBeGreaterThan(0);
      for (const l of geo.labels) {
        expect(
          l.overflow,
          `${l.sel} "${l.text}" scrollWidth ${l.scrollWidth} <= clientWidth ${l.clientWidth}`,
        ).toBeLessThanOrEqual(0.5);
        expect(
          l.inside,
          `${l.sel} "${l.text}" is inside its clipping ancestor (${l.clip})`,
        ).toBe(true);
      }
      // (7) nothing is scrolled out of the top — the "cut header" the stale shot showed.
      expect(geo.scroll.view, '#detail-view scrollTop is 0').toBe(0);
      expect(geo.scroll.backTop, `Back's top ${geo.scroll.backTop} >= 0`).toBeGreaterThanOrEqual(-0.5);
      for (const n of geo.scroll.chain) {
        expect(n.scrollTop, `${n.id} scrollTop is 0 (scrollHeight ${n.scrollHeight} / clientHeight ${n.clientHeight})`).toBe(0);
      }
    });
  }
});



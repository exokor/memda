'use strict';

// The phone "Clear N finished" control is a quiet secondary text action — transparent at rest, dim
// text, 12px/500, a >=44px target with compact 4px horizontal padding — and it must stay
// quiet at 320/390/768 CSS px without overflowing or colliding with the group summary.
//
// Why a real computed-style read: the fill comes from the shared `.row-action` /
// `.row-action.compact` rules, so a specificity regression (quiet variant losing to
// `.row-action.compact`) shows up as `backgroundColor` becoming the bright `var(--fg)`.
// Asserting the computed values catches that; asserting the class list would not.
//
// No timing: every wait is a Playwright web-first condition or an immediate DOM read.

const { expect } = require('@playwright/test');

const VIEWPORTS = [
  { width: 320, height: 664 },
  { width: 390, height: 664 },
  { width: 768, height: 664 },
];

// A fully transparent background is reported as rgba(0, 0, 0, 0) by Chromium (and as the
// keyword by engines that keep the literal); accept only those, so any fill fails.
const TRANSPARENT = new Set(['rgba(0, 0, 0, 0)', 'transparent']);

// ── Row readability beside the Clear control ─────────────────────────────────────────────────────
// The Clear control's own group is a badge-heavy row geometry: the worker rows under
// it carry a long model AND a long machine name. Asserted here, beside the Clear checks, because it
// is the same group — a screenshot of the control's real visual weight is only evidence if the rows
// around it are readable. The contract: name + its ONE state chip on the primary band, model and
// machine in a wrapping secondary band below, content-driven height (no fixed 72 px cap), nothing
// clipped and nothing wider than the phone.
const HOME_ROWS = '#status-content .home-worker-rows .session-row[data-open-session]';
// A name keeps at least this much width at 320 px even with a control beside it — a root row's pin,
// or a finished worker's quiet retire "×" (workers never get a pin, so no row has both).
const MIN_TITLE_WIDTH = 60;
const NOT_CLIPPED = 1; // sub-pixel slack: a rounded rect may report a fraction over its box

// The phone home row's own geometry, read for the spec's row loop. The 72 px cap is
// gone, so `content` is what the row is entitled to (its own min-height, else padding + border + the
// taller column) and `compact` names the ONE shape the old bound still describes: a genuine two-line
// row — a single name line, a single meta line, and the state chip on the name line. A row that
// reflows is measured against `content` instead, and `clipped` proves nothing is cut off.
async function readCompactHomeRows(page, selector) {
  return page.evaluate((sel) => Array.from(document.querySelectorAll(sel)).map((row) => {
    const box = (n) => (n ? n.getBoundingClientRect() : { top: 0, bottom: 0, height: 0 });
    const style = getComputedStyle(row);
    const band = row.querySelector('.session-title-line');
    const title = row.querySelector('.session-title');
    const meta = row.querySelector('.session-meta');
    const chip = band ? band.querySelector('.state-chip') : null;
    const col = (s) => box(row.querySelector(s)).height;
    const lines = (n) => (n ? Math.max(1, Math.round(box(n).height / (parseFloat(getComputedStyle(n).lineHeight) || 1))) : 1);
    return {
      id: row.getAttribute('data-open-session'),
      h: box(row).height,
      content: Math.max(parseFloat(style.minHeight) || 0, parseFloat(style.paddingTop) + parseFloat(style.paddingBottom) + parseFloat(style.borderTopWidth) + Math.max(col('.session-main'), col('.row-actions'))),
      clipped: row.scrollWidth > row.clientWidth + 1 || row.scrollHeight > row.clientHeight + 1,
      compact: !row.querySelector('.session-context') && lines(title) === 1 && lines(meta) === 1 && (!chip || (box(chip).top < box(title).bottom && box(chip).bottom > box(title).top)),
      buttons: row.querySelectorAll('button:not(.phone-session-pin)').length,
      pills: Array.from(band ? band.querySelectorAll('.state-chip') : []).map((n) => n.className),
      lifecycle: Array.from(row.querySelectorAll('.state-chip')).filter((n) => /^(deferred|parked|exited)$/.test(n.textContent.trim())).length,
      text: row.textContent,
    };
  }), selector);
}

// One DOM read for every row in the group: the primary band (name + its chip), the context band,
// the meta line, the controls, and the row's own overflow witnesses.
async function readRowGeometry(page, selector) {
  return page.evaluate((sel) => {
    const box = (node) => {
      const r = node.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
    };
    const overlaps = (a, b) => !!a && !!b
      && a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
    const probe = document.createElement('span');
    document.body.appendChild(probe);
    probe.style.color = 'var(--fg-dim)';
    const dimColor = getComputedStyle(probe).color;
    probe.remove();
    const rows = Array.from(document.querySelectorAll(sel)).map((row) => {
      const rowBox = box(row);
      const style = getComputedStyle(row);
      const titleLine = row.querySelector('.session-title-line');
      const title = row.querySelector('.session-title');
      const chip = titleLine ? titleLine.querySelector('.state-chip') : null;
      const context = row.querySelector('.session-context');
      const meta = row.querySelector('.session-meta');
      const metaText = row.querySelector('.session-meta-text');
      const pin = row.querySelector('.phone-session-pin');
      const retire = row.querySelector('[data-retire-worker]');
      const retireStyle = retire ? getComputedStyle(retire) : null;
      // Any descendant whose border box leaves the row is a bounds failure — discovery, not a list.
      // A zero-area node (display: none reports 0,0) has no box and is not an overflow.
      const stray = Array.from(row.querySelectorAll('*'))
        .filter((node) => {
          const b = box(node);
          return (b.width > 0 || b.height > 0) && (b.right > rowBox.right + 1 || b.left < rowBox.left - 1);
        })
        .map((node) => `${node.tagName.toLowerCase()}.${(node.className || '').toString().split(' ')[0]}`);
      return {
        id: row.getAttribute('data-open-session'),
        worker: !!row.closest('.home-worker-rows'),
        maxHeight: style.maxHeight,
        rowOverflow: { x: row.scrollWidth - row.clientWidth, y: row.scrollHeight - row.clientHeight },
        titleLineBox: titleLine ? box(titleLine) : null,
        titleBox: title ? box(title) : null,
        titleText: title ? title.textContent.trim() : '',
        titleFontSize: title ? parseFloat(getComputedStyle(title).fontSize) : 0,
        chipBox: chip ? box(chip) : null,
        chipText: chip ? chip.textContent.trim() : '',
        titleLineChips: titleLine ? titleLine.querySelectorAll('.state-chip').length : 0,
        titleLineOtherChips: titleLine ? titleLine.querySelectorAll('.model-chip, .machine-chip').length : 0,
        contextBox: context ? box(context) : null,
        contextChips: context
          ? Array.from(context.children).map((node) => ({ text: node.textContent.trim(), title: node.getAttribute('title') || '', model: node.classList.contains('model-chip'), machine: node.classList.contains('machine-chip'), fontSize: parseFloat(getComputedStyle(node).fontSize), box: box(node) }))
          : [],
        metaBox: meta ? box(meta) : null,
        metaText: metaText ? metaText.textContent.trim() : '',
        pinBox: pin ? box(pin) : null,
        retire: retire ? {
          box: box(retire),
          backgroundColor: retireStyle.backgroundColor,
          backgroundImage: retireStyle.backgroundImage,
          boxShadow: retireStyle.boxShadow,
          borderWidths: [retireStyle.borderTopWidth, retireStyle.borderRightWidth, retireStyle.borderBottomWidth, retireStyle.borderLeftWidth].map((w) => parseFloat(w) || 0),
          color: retireStyle.color,
          minWidth: parseFloat(retireStyle.minWidth) || 0,
          minHeight: parseFloat(retireStyle.minHeight) || 0,
          alertText: (retire.textContent || '').trim(),
          ariaLabel: retire.getAttribute('aria-label') || '',
        } : null,
        titleChipOverlap: overlaps(title ? box(title) : null, chip ? box(chip) : null),
        stray,
        rowBox,
        docScrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      };
    });
    return { dimColor, rows };
  }, selector);
}

// Pure assertions over one read row (no page access, so a failure names the row and the fact).
function assertReadableRow(where, row, dimColor) {
  expect(row.maxHeight, `${where}: content-driven height, no fixed cap (got ${row.maxHeight})`).toBe('none');
  expect(row.rowOverflow.x, `${where}: the row must not clip or overflow horizontally`).toBeLessThanOrEqual(NOT_CLIPPED);
  expect(row.rowOverflow.y, `${where}: the row must not clip its content vertically`).toBeLessThanOrEqual(NOT_CLIPPED);
  expect(row.stray, `${where}: nothing inside the row may leave its bounds`).toEqual([]);

  // Primary band: the name and its ONE state chip.
  expect(row.titleLineBox, `${where}: the row has a primary band`).not.toBeNull();
  expect(row.titleText.length, `${where}: the name is present`).toBeGreaterThan(0);
  expect(row.titleFontSize, `${where}: 12px type floor`).toBeGreaterThanOrEqual(12);
  expect(row.titleLineChips, `${where}: at most ONE state chip on the primary band`).toBeLessThanOrEqual(1);
  expect(row.titleLineOtherChips, `${where}: model/machine chips leave the primary band`).toBe(0);
  expect(row.titleBox.width, `${where}: the name keeps a materially useful width`).toBeGreaterThanOrEqual(MIN_TITLE_WIDTH);
  expect(row.titleChipOverlap, `${where}: the name never collides with its state chip`).toBe(false);
  if (row.chipBox) {
    expect(row.chipBox.right, `${where}: the state chip stays inside the row`).toBeLessThanOrEqual(row.rowBox.right + 1);
    expect(row.chipBox.left, `${where}: the state chip stays inside the row`).toBeGreaterThanOrEqual(row.rowBox.left - 1);
  }

  // Secondary band: the machine (and the worker's model) wrap under the primary band, bounded.
  expect(row.contextBox, `${where}: the secondary context band exists under the name`).not.toBeNull();
  expect(row.contextBox.top, `${where}: the context band sits below the primary band`).toBeGreaterThanOrEqual(row.titleLineBox.bottom - 1);
  expect(row.contextChips.length, `${where}: the context band carries the model/machine chips`).toBeGreaterThan(0);
  expect(row.contextChips.filter((chip) => chip.machine), `${where}: the machine identity is retained`).toHaveLength(1);
  if (row.worker) {
    const models = row.contextChips.filter((chip) => chip.model);
    expect(models, `${where}: the worker model identity is retained`).toHaveLength(1);
    expect(models[0].fontSize, `${where}: the model stays secondary 12px text`).toBe(12);
  }
  for (const chip of row.contextChips) {
    expect(chip.text.length, `${where}: a context chip is never empty`).toBeGreaterThan(0);
    expect(chip.box.top, `${where}: ${chip.text} sits below the primary band`).toBeGreaterThanOrEqual(row.titleLineBox.bottom - 1);
    expect(chip.box.left, `${where}: ${chip.text} stays inside the row`).toBeGreaterThanOrEqual(row.rowBox.left - 1);
    expect(chip.box.right, `${where}: ${chip.text} stays inside the row`).toBeLessThanOrEqual(row.rowBox.right + 1);
  }
  // The machine chip keeps its FULL name in the accessible title even when the pill ellipsizes.
  const machine = row.contextChips.find((c) => c.title.startsWith('Runs on'));
  if (machine) {
    const name = machine.text.replace(/^[^\w]*\s*/, '');
    expect(machine.title, `${where}: the machine's full name stays in its title`).toContain(name);
  }

  // The meta line (agent · project · age + diff/landing) stays readable and inside the row.
  expect(row.metaBox, `${where}: the meta line exists`).not.toBeNull();
  expect(row.metaText.length, `${where}: the meta line keeps its text`).toBeGreaterThan(0);
  expect(row.metaBox.top, `${where}: the meta line sits below the context band`).toBeGreaterThanOrEqual(row.contextBox.bottom - 1);
  expect(row.metaBox.right, `${where}: the meta line stays inside the row`).toBeLessThanOrEqual(row.rowBox.right + 1);

  // Controls keep their >=44px target; a retire "×" is quiet (never the bright `var(--fg)` fill).
  if (row.pinBox) {
    expect(row.pinBox.width, `${where}: the pin keeps its 44px target`).toBeGreaterThanOrEqual(44);
    expect(row.pinBox.height, `${where}: the pin keeps its 44px target`).toBeGreaterThanOrEqual(44);
  }
  if (row.retire) {
    expect(TRANSPARENT.has(row.retire.backgroundColor), `${where}: the retire control is quiet (got ${row.retire.backgroundColor})`).toBe(true);
    expect(row.retire.backgroundImage, `${where}: the retire control paints no image`).toBe('none');
    expect(row.retire.boxShadow, `${where}: the retire control has no shadow`).toBe('none');
    for (const width of row.retire.borderWidths) expect(width, `${where}: the retire control has no border`).toBe(0);
    expect(row.retire.color, `${where}: the retire control uses the dim token`).toBe(dimColor);
    expect(row.retire.minWidth, `${where}: retire target floor`).toBeGreaterThanOrEqual(44);
    expect(row.retire.minHeight, `${where}: retire target floor`).toBeGreaterThanOrEqual(44);
    expect(row.retire.box.width, `${where}: retire rendered width`).toBeGreaterThanOrEqual(44);
    expect(row.retire.box.height, `${where}: retire rendered height`).toBeGreaterThanOrEqual(44);
    expect(row.retire.alertText.length, `${where}: the retire control keeps its label`).toBeGreaterThan(0);
    expect(row.retire.ariaLabel, `${where}: the retire control keeps its accessible name`).toContain('Retire');
  }

  // Never wider than the phone.
  expect(row.docScrollWidth, `${where}: no horizontal page overflow`).toBeLessThanOrEqual(row.innerWidth + 1);
}

// The app's own theme entry point (public/m/index.html defines window.CTMMobileTheme), never a
// hand-set attribute — the screenshot then shows the same theme the user's phone would.
async function setTheme(page, mode) {
  await page.evaluate((value) => window.CTMMobileTheme.apply(value, false), mode);
}

// The focus ring's computed values, read against the live accent token (never a hardcoded color).
async function readFocusRing(page, selector) {
  return page.evaluate((sel) => {
    const style = getComputedStyle(document.querySelector(sel));
    const probe = document.createElement('span');
    probe.style.color = 'var(--blue)';
    document.body.appendChild(probe);
    const accent = getComputedStyle(probe).color;
    probe.remove();
    return { style: style.outlineStyle, width: parseFloat(style.outlineWidth), offset: parseFloat(style.outlineOffset), color: style.outlineColor, accent };
  }, selector);
}

// One DOM read: the control's computed style, its resolved accent/dim tokens (from a
// throwaway probe so the assertion tracks the theme, not a hardcoded color), the
// anti-clipping witness, and the head/toggle/rows geometry.
async function readControl(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const probe = document.createElement('span');
    document.body.appendChild(probe);
    probe.style.color = 'var(--fg-dim)';
    const dimColor = getComputedStyle(probe).color;
    probe.style.color = 'var(--blue)';
    const accentColor = getComputedStyle(probe).color;
    probe.remove();
    const head = el.closest('.home-worker-head');
    const toggle = el.previousElementSibling;
    const rows = head ? head.parentElement.querySelector('.home-worker-rows') : null;
    const toggleRect = toggle ? toggle.getBoundingClientRect() : null;
    const rowsRect = rows ? rows.getBoundingClientRect() : null;
    return {
      text: (el.textContent || '').trim(),
      classes: String(el.className),
      tagName: el.tagName,
      backgroundColor: style.backgroundColor,
      backgroundImage: style.backgroundImage,
      boxShadow: style.boxShadow,
      borderWidths: [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth],
      borderStyles: [style.borderTopStyle, style.borderRightStyle, style.borderBottomStyle, style.borderLeftStyle],
      color: style.color,
      dimColor,
      accentColor,
      fontSize: style.fontSize,
      fontWeight: style.fontWeight,
      minWidth: parseFloat(style.minWidth),
      minHeight: parseFloat(style.minHeight),
      paddingLeft: parseFloat(style.paddingLeft),
      paddingRight: parseFloat(style.paddingRight),
      labelUnclipped: el.scrollWidth <= el.clientWidth + 1,
      rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height },
      toggleRight: toggleRect ? toggleRect.right : null,
      rowsTop: rowsRect ? rowsRect.top : null,
      docScrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    };
  }, selector);
}

// Chromium only paints the focus ring for `:focus-visible`. A programmatic focus() is a
// best-effort first try; the deterministic fallback is real Tab traversal (a keyboard
// interaction, so the landing element matches `:focus-visible`). Neither path sleeps.
async function focusWithVisibleRing(page, selector) {
  const matched = await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    el.focus();
    return el.matches(':focus-visible');
  }, selector);
  if (matched) return true;
  await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur(); });
  for (let step = 0; step < 60; step += 1) {
    await page.keyboard.press('Tab');
    const focused = await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      return el === document.activeElement && el.matches(':focus-visible');
    }, selector);
    if (focused) return true;
  }
  return false;
}

/**
 * Assert the quiet `Clear N finished` treatment at every phone/tablet width, then restore
 * the caller's viewport. Throws on the first failing viewport (so the failure names the
 * width); the finally block restores the viewport even when an assertion fails.
 */
async function assertQuietClearFinishedUx(page, testInfo, options = {}) {
  const selector = options.selector || '#status-content [data-retire-lead]';
  const expectedLabel = options.expectedLabel;
  const original = page.viewportSize();
  const observed = [];
  try {
    for (const viewport of VIEWPORTS) {
      const at = `${viewport.width}px`;
      await page.setViewportSize(viewport);
      const control = page.locator(selector).first();
      await control.waitFor({ state: 'visible' });
      const read = await readControl(page, selector);
      expect(read, `${at}: the clear control must exist`).not.toBeNull();

      // Quiet at rest: no fill, image, shadow or border; dim text at 12px/500.
      expect(TRANSPARENT.has(read.backgroundColor), `${at}: background must be transparent (got ${read.backgroundColor})`).toBe(true);
      expect(read.backgroundImage, `${at}: no background-image`).toBe('none');
      expect(read.boxShadow, `${at}: no box-shadow`).toBe('none');
      for (const style of read.borderStyles) expect(['none', 'hidden'], `${at}: no border style`).toContain(style);
      for (const width of read.borderWidths) expect(parseFloat(width) || 0, `${at}: no border width`).toBe(0);
      expect(read.color, `${at}: text must use the dim token`).toBe(read.dimColor);
      expect(read.fontSize, `${at}: 12px type`).toBe('12px');
      expect(read.fontWeight, `${at}: weight 500`).toBe('500');

      // Target geometry stays >= 44px and the label is not clipped by a width cap.
      expect(read.minWidth, `${at}: min-width floor`).toBeGreaterThanOrEqual(44);
      expect(read.minHeight, `${at}: min-height floor`).toBeGreaterThanOrEqual(44);
      expect(read.rect.width, `${at}: rendered width`).toBeGreaterThanOrEqual(44);
      expect(read.rect.height, `${at}: rendered height`).toBeGreaterThanOrEqual(44);
      expect(read.paddingLeft, `${at}: compact inline padding`).toBe(4);
      expect(read.paddingRight, `${at}: compact inline padding`).toBe(4);
      expect(read.labelUnclipped, `${at}: the label must not be clipped`).toBe(true);

      // The compact modifier is still on the element: this is what proves the explicit
      // `.home-worker-clear.row-action` rule beat `.row-action.compact` above.
      expect(read.classes, `${at}: native button keeps its classes`).toContain('row-action');
      expect(read.classes, `${at}: native button keeps its classes`).toContain('compact');
      if (expectedLabel) expect(read.text, `${at}: label/count preserved`).toBe(expectedLabel);

      // No horizontal overflow, and the action never overlaps the group summary.
      expect(read.docScrollWidth, `${at}: no horizontal page overflow`).toBeLessThanOrEqual(read.innerWidth + 1);
      expect(read.rect.left, `${at}: control stays in the viewport`).toBeGreaterThanOrEqual(-0.5);
      expect(read.rect.right, `${at}: control stays in the viewport`).toBeLessThanOrEqual(read.innerWidth + 1);
      if (read.toggleRight !== null) {
        expect(read.rect.left, `${at}: no overlap with the summary toggle`).toBeGreaterThanOrEqual(read.toggleRight - 1);
      }
      if (read.rowsTop !== null) {
        expect(read.rect.bottom, `${at}: the action stays on the summary line`).toBeLessThanOrEqual(read.rowsTop + 1);
      }

      // Native semantics unchanged (the functional POST assertion lives in the spec body).
      expect(read.tagName, `${at}: still a native button`).toBe('BUTTON');

      const focused = await focusWithVisibleRing(page, selector);
      expect(focused, `${at}: the control must take keyboard focus-visible`).toBe(true);
      const ring = await readFocusRing(page, selector);
      expect(ring.style, `${at}: focus ring is a solid outline`).toBe('solid');
      expect(ring.width, `${at}: focus ring width`).toBeGreaterThanOrEqual(2);
      expect(ring.offset, `${at}: focus ring offset`).toBeGreaterThanOrEqual(2);
      expect(ring.color, `${at}: focus ring uses the accent`).toBe(ring.accent);

      await control.evaluate(node => node.blur());

      // The rows under the control are readable at this width, and a retire "×" is as quiet
      // as the Clear control while keeping its >=44px target and its focus-visible ring.
      // The group's own root row is checked beside its workers: the clear control names its lead, so
      // the badge-heavy root that carries the summary is never the unchecked row in the screenshot.
      const leadId = await control.getAttribute('data-retire-lead');
      const rowSelector = options.rowsSelector
        || [HOME_ROWS, leadId ? `#status-content .session-row[data-open-session="${leadId}"]` : null].filter(Boolean).join(', ');
      const geometry = await readRowGeometry(page, rowSelector);
      expect(geometry.rows.length, `${at}: the fixture renders its badge-heavy worker rows`).toBeGreaterThan(0);
      for (const row of geometry.rows) assertReadableRow(`${at}: row ${row.id}`, row, geometry.dimColor);
      // Descendant-combine per selector: a bare `${rowSelector} [data-retire-worker]` would bind the
      // descendant to the LAST selector of the comma list only (the lead row, which has no retire).
      const retireSelector = rowSelector.split(',').map((part) => `${part.trim()} [data-retire-worker]`).join(', ');
      if (await page.locator(retireSelector).count()) {
        expect(await focusWithVisibleRing(page, retireSelector), `${at}: the retire control takes keyboard focus-visible`).toBe(true);
        const retireRing = await readFocusRing(page, retireSelector);
        expect(retireRing.style, `${at}: retire focus ring is a solid outline`).toBe('solid');
        expect(retireRing.width, `${at}: retire focus ring width`).toBeGreaterThanOrEqual(2);
        expect(retireRing.color, `${at}: retire focus ring uses the accent`).toBe(retireRing.accent);
        await page.locator(retireSelector).first().evaluate(node => node.blur());
      }

      // Contextual evidence, not a pixel golden: the group summary line AND the worker rows
      // beneath it, so a reviewer sees the action's real visual weight in place.
      const clip = await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        const head = el.closest('.home-worker-head');
        const rows = head.parentElement.querySelector('.home-worker-rows');
        const a = head.getBoundingClientRect();
        const b = rows ? rows.getBoundingClientRect() : a;
        const left = Math.max(0, Math.min(a.left, b.left) - 12) + window.scrollX;
        const top = Math.max(0, Math.min(a.top, b.top) - 14) + window.scrollY;
        const right = Math.min(window.innerWidth, Math.max(a.right, b.right) + 12) + window.scrollX;
        const bottom = Math.max(a.bottom, b.bottom) + window.scrollY + 12;
        return { x: left, y: top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) };
      }, selector);
      // Evidence in both themes: the dark shot keeps its historical name, the light one is new, and
      // the app's own theme entry point is restored before the loop leaves this width.
      const themeMode = await page.evaluate(() => document.documentElement.dataset.themeMode || 'dark');
      for (const theme of ['dark', 'light']) {
        await setTheme(page, theme);
        const name = theme === 'dark' ? `clear-finished-ux-${viewport.width}.png` : `clear-finished-ux-${viewport.width}-light.png`;
        const shot = testInfo.outputPath(name);
        await page.screenshot({ path: shot, clip });
        await testInfo.attach(name, { path: shot, contentType: 'image/png' });
      }
      await setTheme(page, themeMode);
      observed.push({ viewport: at, style: read, rows: geometry.rows });
    }
  } finally {
    if (original) await page.setViewportSize(original);
  }
  return observed;
}

module.exports = { assertQuietClearFinishedUx, readCompactHomeRows, VIEWPORTS };

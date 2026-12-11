'use strict';

// Browser proof for the session-list type-to-search design.
//
// The mechanism (public/js/core/session-list-type-to-search.js) redirects a printable key into
// #recent-search ONLY while the sidebar is the owner's working surface and no terminal / text
// field holds focus. These cases pin that: typing after a click on list space reaches the box
// and runs the EXISTING local filter; a session-row press never hands the keys to the box (see the
// exclusion below); the keys the rest of the page owns (⌘K, Escape, a sidebar <select>, anything
// outside the sidebar) are untouched.
//
// This rule EXCLUDES a session-row press, because of what this build measures (probe that
// dispatches no keys and does not involve the module): a row click activates the terminal at
// pointerdown (index.html:26427-26443) and the browser's own mousedown default then blurs it, so
// document.activeElement ends on <body> — the row press would otherwise read as list space and this
// feature would take the owner's next keys. A row switch therefore leaves focus off the search box.
// Where focus ends after a row click is a SEPARATE pre-existing defect and is deliberately NOT
// asserted here — only that the box never takes the keys.
//
// `#sidebar-resize` is a SIBLING of #sidebar (sidebar closes at index.html:394, the divider is :395),
// so pressing the divider is not a sidebar surface either; the refusal branches are exercised through
// a focused <select> and the search box, and pinned exhaustively at the unit level
// (tests/session-list-type-to-search.test.js).
//
// The harness boots its own CTM instance (installRenderIsolation); nothing here touches 3456/3457.

const { test, expect } = require('@playwright/test');
const {
  openCTM,
  installRenderIsolation,
  createSession,
  waitForTerminalOutput,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

// The "RECENT SESSIONS" heading: non-focusable list space inside #sidebar, the click target this rule is
// built around (clicking it leaves focus on <body>).
const recentHeader = (page) => page.locator('#sidebar h3').filter({ hasText: 'Recent Sessions' });

const searchValue = (page) => page.evaluate(() => document.getElementById('recent-search').value);

const searchIsFocused = (page) => page.evaluate(
  () => document.activeElement === document.getElementById('recent-search'),
);

const activeTab = (page) => page.evaluate(() => window._ctmState.activeTab);

// Two live sessions rendered in the sidebar's Active list, with NO PTY behind them (the
// recent-open-reveal.spec.js fixture shape). `meta.label` is what activeSessionDisplayLabel reads,
// so the sidebar's own local filter can be observed narrowing the list to the matching row.
async function seedLiveSessions(page, rows) {
  await page.evaluate((items) => {
    const now = Date.now();
    state.sessions.clear();
    state.tabOrder = [];
    items.forEach((item, i) => {
      state.sessions.set(item.id, {
        id: item.id,
        _id: item.id,
        meta: {
          id: item.id,
          label: item.label,
          title: item.label,
          cmd: 'codex',
          cwd: '/tmp/session-type-search-fixture',
          createdAt: now - (i + 1) * 60_000,
          lastActivity: now - (i + 1) * 60_000,
          lastPtyActivity: now - (i + 1) * 60_000,
          lastAgentOutputAt: now - (i + 1) * 60_000,
        },
        linkedPrompts: [],
      });
    });
    state.tabOrder = items.map((item) => item.id);
    currentActiveSort = 'by_activity';
    renderSessionList(true);
  }, rows);
}

const NODE_FIXTURE = (text) => ['-e', `process.stdout.write('${text}\\n'); setInterval(() => {}, 60000);`];

test.describe('session list type-to-search', () => {
  test('a click on list space sends the next keys into #recent-search and filters the list', async ({ page }) => {
    await openCTM(page);
    await seedLiveSessions(page, [
      { id: 'tts-type-0001', label: 'tts alpha fixture' },
      { id: 'tts-type-0002', label: 'tts abc fixture' },
    ]);
    await expect(page.locator('#session-list .session-item')).toHaveCount(2);

    await recentHeader(page).click();

    // Pre-condition: the click landed on non-focusable list space, so nothing (least of all
    // the terminal) holds focus, and the box is empty and unfiltered.
    expect(await page.evaluate(() => {
      const a = document.activeElement;
      return a === document.body || a === document.documentElement;
    })).toBe(true);
    expect(await searchValue(page)).toBe('');

    await page.keyboard.type('abc');

    // The key went into the box, at the end, and focus is there now.
    await expect(page.locator('#recent-search')).toBeFocused();
    await expect(page.locator('#recent-search')).toHaveValue('abc');
    // The EXISTING local filter ran (index.html:34541-34563, 150 ms coalesced): only the row whose
    // label matches survives, so this is the search the module fed, not a second implementation.
    await expect(page.locator('#session-list .session-item')).toHaveCount(1);
    await expect(page.locator('#session-list .session-item')).toHaveAttribute('data-session-id', 'tts-type-0002');
  });

  test('a press on an Active session row never hands the keys to the box', async ({ page }) => {
    test.setTimeout(90_000);
    await openCTM(page);
    const first = await createSession(page, 'node', NODE_FIXTURE('TTS_ROW_A'));
    await waitForTerminalOutput(page, 'TTS_ROW_A', { sessionId: first });
    const second = await createSession(page, 'node', NODE_FIXTURE('TTS_ROW_B'));
    await waitForTerminalOutput(page, 'TTS_ROW_B', { sessionId: second });

    const row = (id) => page.locator(`#session-list .session-item[data-session-id="${id}"]`);

    // 1. the ALREADY-active row (a re-click: no activation, no terminal focus).
    expect(await activeTab(page)).toBe(second);
    await row(second).click();
    await page.keyboard.type('xyz');
    expect(await searchValue(page)).toBe('');
    expect(await searchIsFocused(page)).toBe(false);

    // 2. a DIFFERENT session's row (a genuine switch — the rule refuses the row press either way).
    await row(first).click();
    await expect.poll(() => activeTab(page)).toBe(first);
    await page.keyboard.type('xyz');
    expect(await searchValue(page)).toBe('');
    expect(await searchIsFocused(page)).toBe(false);

    // Nothing is asserted about where focus ends after a row click: this build leaves it on <body>
    // (see the header note) and that pre-existing focus loss is not this feature's contract.
  });

  test('after a list-space click ⌘K still opens the palette and Escape in the box still clears it', async ({ page }) => {
    await openCTM(page);
    await recentHeader(page).click();
    await page.keyboard.type('ab');
    await expect(page.locator('#recent-search')).toHaveValue('ab');

    // ⌘K is a different search surface (index.html:34587-34593) and must stay untouched: the
    // chord is not a printable key, so the module never sees it.
    await page.keyboard.press('Meta+k');
    await expect(page.locator('#session-command-palette')).toBeVisible();
    await expect(page.locator('#session-palette-input')).toBeFocused();
    expect(await searchValue(page)).toBe('ab');

    // Escape with the palette focused closes the palette (its own handler) and leaves the box alone.
    await page.keyboard.press('Escape');
    await expect(page.locator('#session-command-palette')).toHaveCount(0);
    expect(await searchValue(page)).toBe('ab');

    // Escape INSIDE the box still clears it (index.html:34568-34581, untouched).
    await page.locator('#recent-search').click();
    await expect(page.locator('#recent-search')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.locator('#recent-search')).toHaveValue('');
  });

  test('a sidebar <select> keeps its own type-ahead — the box is untouched', async ({ page }) => {
    await openCTM(page);
    await recentHeader(page).click();

    // The visible sidebar <select>: the project filter (#project-filter) is `display:none`
    // (app.css .filter-select-native), so the sort picker is the sidebar control this rule is about.
    // The editable branch (isUserEditableFocusElement → SELECT, session-selectors.js:38) is what
    // refuses the key here — the surface IS the sidebar and focus IS inside it.
    const sort = page.locator('#active-sort');
    await expect(sort).toBeVisible();
    await sort.focus();
    await expect(sort).toBeFocused();

    await page.keyboard.type('x');

    expect(await searchValue(page)).toBe('');
    await expect(sort).toBeFocused();
  });

  test('an interaction outside the sidebar never sends keys to the box', async ({ page }) => {
    await openCTM(page);
    await createSession(page, 'node', NODE_FIXTURE('TTS_OUTSIDE'));

    // 1. a click inside the terminal area (outside #sidebar)
    const area = page.locator('#terminal-area');
    const box = await area.boundingBox();
    await page.mouse.click(Math.round(box.x + box.width - 8), Math.round(box.y + box.height - 8));

    // 2. then a click on the sidebar width divider — a SIBLING of #sidebar (index.html:395), so it
    //    does not make the sidebar the surface either. Its mousedown preventDefault keeps whatever
    //    focus the first click left (the xterm textarea, or <body>) — deliberately NOT asserted here,
    //    since that is incidental: the claim is that no pointer interaction outside the sidebar can
    //    make the module feed the box, whichever of those two holds focus.
    await page.locator('#sidebar-resize').click();

    await page.keyboard.type('z');

    expect(await searchValue(page)).toBe('');
    expect(await searchIsFocused(page)).toBe(false);
  });
});

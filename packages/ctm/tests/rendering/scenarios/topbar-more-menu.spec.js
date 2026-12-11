// @ts-check
const { test, expect } = require('@playwright/test');
const { getBaseURL, openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

function fulfillJson(route, body, status = 200) {
  return route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
}

test.describe('Topbar More menu', () => {
  test('renders above the session chrome in light mode', async ({ page }) => {
    await page.setViewportSize({ width: 1500, height: 900 });
    await openCTM(page);

    await page.evaluate(() => window.CTMTheme?.apply('light', { saveLocal: true }));
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');

    await page.locator('#nav-more-button').click();
    const menu = page.locator('#nav-more-dropdown');
    await expect(menu).toBeVisible();
    await expect(page.locator('#nav-more-button')).toHaveAttribute('aria-expanded', 'true');
    await expect(menu).toContainText('Insights');
    await expect(menu).not.toContainText('Rules');
    await expect(menu).not.toContainText('Backups');
    await expect(menu).toContainText('Worktrees');
    // Machines moved OFF the top row and into this menu.
    await expect(menu).toContainText('Machines');
    await expect(page.locator('#topbar-nav > [data-nav="machines"]')).toHaveCount(0);
    await expect(menu).not.toContainText('MEMDA');
    await expect(menu).not.toContainText('Review');
    await expect(page.locator('#topbar-nav > [data-nav="codereview"]')).toBeVisible();
    await expect(page.locator('#topbar-nav > [data-nav="memda"]')).toBeVisible();
    const navKeys = await page.locator('#topbar-nav > [data-nav]').evaluateAll(els => els.map(e => e.dataset.nav));
    expect(navKeys.slice(0, 5)).toEqual(['sessions', 'prompts', 'codereview', 'memda', 'models']);

    const metrics = await page.evaluate(() => {
      const menuEl = document.getElementById('nav-more-dropdown');
      const buttonEl = document.getElementById('nav-more-button');
      const topbarEl = document.getElementById('topbar');
      if (!menuEl || !buttonEl || !topbarEl) throw new Error('Missing topbar More menu elements');
      const m = menuEl.getBoundingClientRect();
      const b = buttonEl.getBoundingClientRect();
      const x = Math.min(Math.max(m.left + 20, 1), window.innerWidth - 2);
      const sampleYs = [m.top + 10, m.top + m.height / 2, m.bottom - 10];
      return {
        menuTop: m.top,
        menuBottom: m.bottom,
        menuLeft: m.left,
        menuRight: m.right,
        buttonBottom: b.bottom,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        topbarZ: Number(getComputedStyle(topbarEl).zIndex || 0),
        samples: sampleYs.map((y) => {
          const target = document.elementFromPoint(x, y);
          return {
            y,
            inside: !!target && menuEl.contains(target),
            target: target ? `${target.tagName.toLowerCase()}#${target.id || ''}.${String(target.className || '')}` : null,
          };
        }),
      };
    });

    expect(metrics.menuTop).toBeGreaterThan(metrics.buttonBottom);
    expect(metrics.menuLeft).toBeGreaterThanOrEqual(0);
    expect(metrics.menuRight).toBeLessThanOrEqual(metrics.viewportWidth);
    expect(metrics.menuBottom).toBeLessThanOrEqual(metrics.viewportHeight);
    expect(metrics.topbarZ).toBeGreaterThan(3000);
    expect(metrics.samples.every((sample) => sample.inside), JSON.stringify(metrics.samples, null, 2)).toBe(true);

    // The entry opens the page, closes the menu, and the
    // More ▾ button quietly shows it holds the current page — without ever taking `.active`.
    if (!(await menu.isVisible())) await page.locator('#nav-more-button').click();
    await page.locator('#nav-more-dropdown [data-nav="machines"]').click();
    await expect(page.locator('#machines-panel')).toBeVisible();
    await expect(menu).toBeHidden();
    await expect(page.locator('#nav-more-button')).toHaveClass(/nav-more-has-active/);
    await expect(page.locator('#nav-more-button')).not.toHaveClass(/(^|\s)active(\s|$)/);
  });

  test('hosts backup management in a Settings Backups tab with an editable CTM backup folder', async ({ page }) => {
    let ctmBackupDir = '/tmp/ctm-custom-backups';
    let memdaBackupDir = '/tmp/memda-brain-backups';
    const defaultBackupDir = '/tmp/ctm-default-backups';
    const backupPuts = [];

    await page.route('**/api/backups**', async (route) => fulfillJson(route, {
      backups: [
        { name: 'task-manager-2026-06-08-manual.db.gz', size: 8192, createdAt: '2026-06-08T12:00:00.000Z', path: `${ctmBackupDir}/task-manager-2026-06-08-manual.db.gz` },
      ],
      db_path: '/tmp/ctm-data/task-manager.db',
      data_dir: '/tmp/ctm-data',
      db_size: 2048,
      backup_dir: ctmBackupDir,
      default_backup_dir: defaultBackupDir,
      configured_backup_dir: ctmBackupDir,
      backup_dir_source: 'settings',
    }));
    await page.route('**/api/memda/backups**', async (route) => fulfillJson(route, {
      data: {
        backups: [],
        db_path: '/tmp/memda-data/memda-brain.db',
        data_dir: '/tmp/memda-data',
        db_size: 4096,
        backup_dir: memdaBackupDir,
        default_backup_dir: '/tmp/memda-default-backups',
        configured_backup_dir: memdaBackupDir,
        backup_dir_source: 'settings',
      },
    }));
    await page.route('**/api/projects**', async (route) => fulfillJson(route, [
      { path: '/tmp/known-storage-project', exists: true },
    ]));
    await page.route('**/api/storage/backup-dirs**', async (route) => {
      if (route.request().method() !== 'PUT') return route.continue();
      const body = JSON.parse(route.request().postData() || '{}');
      backupPuts.push(body);
      if (Object.prototype.hasOwnProperty.call(body, 'backup_dir')) {
        ctmBackupDir = body.backup_dir || defaultBackupDir;
      }
      if (Object.prototype.hasOwnProperty.call(body, 'ctm_backup_dir')) {
        ctmBackupDir = body.ctm_backup_dir || defaultBackupDir;
      }
      if (Object.prototype.hasOwnProperty.call(body, 'memda_backup_dir')) {
        memdaBackupDir = body.memda_backup_dir || '/tmp/memda-default-backups';
      }
      return fulfillJson(route, { ok: true, ctm: { backup_dir: ctmBackupDir }, memda: { backup_dir: memdaBackupDir } });
    });

    await page.setViewportSize({ width: 1500, height: 900 });
    await openCTM(page);

    await page.locator('#nav-more-button').click();
    await expect(page.locator('#nav-more-dropdown')).not.toContainText('Backups');

    await page.locator('#topbar-nav [data-nav="setup"]').click();
    await page.waitForSelector('#setup-panel.active');
    await expect(page.locator('#setup-panel .setup-tab[data-tab="backups"]')).toBeVisible();
    await page.locator('#setup-panel .setup-tab[data-tab="backups"]').click();
    await expect(page.locator('#setup-section-backups')).toBeVisible();
    await expect(page.locator('#setup-section-advanced')).toBeHidden();

    await expect(page.locator('#setup-storage-ctm-data-dir')).toHaveValue('/tmp/ctm-data');
    await expect(page.locator('#setup-storage-memda-data-dir')).toHaveValue('/tmp/memda-data');
    await expect(page.locator('#setup-storage-ctm-backup-dir')).toHaveValue('/tmp/ctm-custom-backups');
    await expect(page.locator('#setup-storage-memda-backup-dir')).toHaveValue('/tmp/memda-brain-backups');
    await expect(page.locator('#setup-storage-ctm-source')).toContainText('Custom');
    await expect(page.locator('#backups-body')).toContainText('CTM Backups (1)');
    await expect(page.locator('#backups-body')).toContainText('Memda Brain Backups (0)');

    await expect(page.locator('[data-storage-path-picker="setup-storage-ctm-data-dir"] .ns-path-hotkey')).toHaveCount(0);
    await page.locator('#setup-storage-ctm-data-dir').click();
    await expect(page.locator('#setup-storage-ctm-data-dir-suggestions')).toBeVisible();
    await page.locator('#setup-storage-ctm-data-dir').fill('known-storage');
    await expect(page.locator('#setup-storage-ctm-data-dir-suggestions')).toContainText('known-storage-project');
    await page.keyboard.press('Enter');
    await expect(page.locator('#setup-storage-ctm-data-dir')).toHaveValue('/tmp/known-storage-project');
    await expect(page.locator('#setup-storage-ctm-data-dir-statusline')).toContainText('Known CTM project folder');

    await page.locator('#setup-storage-ctm-backup-dir').fill('/tmp/ctm-other-backups');
    await page.getByRole('button', { name: 'Save Backup Folders' }).click();

    await expect.poll(() => backupPuts.at(-1)?.ctm_backup_dir).toBe('/tmp/ctm-other-backups');
    await expect(page.locator('#setup-storage-ctm-status')).toContainText('/tmp/ctm-other-backups');
  });

  test('routes legacy Backups links to Settings Backups', async ({ page }) => {
    await page.route('**/api/backups**', async (route) => fulfillJson(route, {
      backups: [],
      db_path: '/tmp/ctm-data/task-manager.db',
      data_dir: '/tmp/ctm-data',
      db_size: 2048,
      backup_dir: '/tmp/ctm-default-backups',
      default_backup_dir: '/tmp/ctm-default-backups',
      configured_backup_dir: '',
      backup_dir_source: 'default',
    }));
    await page.route('**/api/memda/backups**', async (route) => fulfillJson(route, {
      data: { backups: [], db_path: '/tmp/memda-data/memda-brain.db', data_dir: '/tmp/memda-data', db_size: 4096, backup_dir: '/tmp/memda-brain-backups' },
    }));

    await page.setViewportSize({ width: 1500, height: 900 });
    // Enter via /index.html (as openCTM does for hashes): a bare "/" on a server that
    // still needsSetup() 302s to /index.html#setup and that fragment replaces #view=backups.
    await page.goto(`${getBaseURL()}/index.html#view=backups`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => {
      return window._ctmState && window._ctmState.ws && window._ctmState.ws.readyState === 1;
    });
    await page.waitForFunction(() => {
      return window._ctmState && window._ctmState._serverReady === true;
    });

    await page.waitForSelector('#setup-panel.active');
    await expect(page.locator('#setup-panel .setup-tab[data-tab="backups"]')).toHaveClass(/active/);
    await expect(page.locator('#setup-section-backups')).toBeVisible();
  });

  test('renders CTM backups even when Memda brain backups fail', async ({ page }) => {
    await page.route('**/api/backups**', async (route) => fulfillJson(route, {
      backups: [
        { name: 'task-manager-2026-06-09T00-50-38-daily.db.gz', size: 4096, createdAt: '2026-06-09T00:50:55.110Z' },
      ],
      db_path: '/tmp/ctm-data/task-manager.db',
      data_dir: '/tmp/ctm-data',
      db_size: 2048,
      backup_dir: '/tmp/ctm-backups',
      default_backup_dir: '/tmp/ctm-backups',
      configured_backup_dir: '',
      backup_dir_source: 'default',
    }));
    await page.route('**/api/memda/backups**', async (route) => fulfillJson(route, {
      error: 'Memda backup inventory unavailable',
    }, 503));

    await page.setViewportSize({ width: 1500, height: 900 });
    await openCTM(page);
    await page.locator('#topbar-nav [data-nav="setup"]').click();
    await page.locator('#setup-panel .setup-tab[data-tab="backups"]').click();

    await expect(page.locator('#backups-body')).toContainText('CTM Backups (1)');
    await expect(page.locator('#backups-body')).toContainText('task-manager-2026-06-09T00-50-38-daily.db.gz');
    await expect(page.locator('#backups-body')).toContainText('Failed to load Memda brain backups');
    await expect(page.locator('#backups-body')).not.toContainText('Loading backups...');
  });
});

// ---------------------------------------------------------------------------
// The top bar fits any window from 320 px up.
// ---------------------------------------------------------------------------
const ALL_NAV = ['sessions', 'prompts', 'codereview', 'memda', 'models', 'machines', 'insights', 'permissions', 'worktrees', 'setup'];
// The three pop-ups that hang off the bar; their boxes may legitimately leave it.
const TOPBAR_MENU_CONTAINERS = '#app-menu, #instance-profile-menu, #nav-more-dropdown';
const SWEEP_WIDTHS = [320, 360, 390, 430, 600, 744, 760, 768, 820, 900, 960, 1000, 1024, 1280, 1500];

async function probeTopbar(page, width) {
  return page.evaluate(({ w, excluded }) => {
    const topbar = document.getElementById('topbar');
    if (!topbar) throw new Error('Missing #topbar');
    const doc = document.documentElement;
    const excludedEls = Array.from(document.querySelectorAll(excluded));
    const offenders = [];
    for (const el of topbar.querySelectorAll('*')) {
      if (!el.checkVisibility()) continue;
      if (excludedEls.some((x) => x === el || x.contains(el))) continue;
      const rect = el.getBoundingClientRect();
      if (rect.right > w + 0.5) {
        const cls = String(el.className || '').trim().replace(/\s+/g, '.');
        offenders.push(`${el.tagName.toLowerCase()}#${el.id || '-'}${cls ? '.' + cls : ''} right=${Math.round(rect.right)}`);
      }
    }
    const counts = {};
    for (const el of document.querySelectorAll('#topbar-nav [data-nav]')) {
      counts[el.dataset.nav] = (counts[el.dataset.nav] || 0) + 1;
    }
    const moreBtn = document.getElementById('nav-more-button');
    const setupPill = document.querySelector('#topbar-nav [data-nav="setup"]');
    return {
      scrollWidth: doc.scrollWidth,
      clientWidth: doc.clientWidth,
      topbarHeight: Math.round(topbar.getBoundingClientRect().height),
      offenders,
      counts,
      moreVisible: !!moreBtn && moreBtn.checkVisibility(),
      setupVisible: !!setupPill && setupPill.checkVisibility(),
    };
  }, { w: width, excluded: TOPBAR_MENU_CONTAINERS });
}

function assertTopbarFits(probe, W) {
  const offenderText = probe.offenders.length ? probe.offenders.join(' | ') : 'none';
  expect(
    probe.scrollWidth,
    `W=${W}: document scrollWidth ${probe.scrollWidth} > clientWidth ${probe.clientWidth}; elements past the viewport: ${offenderText}`,
  ).toBeLessThanOrEqual(probe.clientWidth);
  expect(
    probe.offenders,
    `W=${W}: top-bar elements whose right edge passes the viewport (${probe.offenders.length}): ${offenderText}`,
  ).toEqual([]);
  expect(probe.topbarHeight, `W=${W}: #topbar height must stay one 44px row`).toBe(44);
  expect(probe.moreVisible, `W=${W}: #nav-more-button is not visible`).toBe(true);
  expect(probe.setupVisible, `W=${W}: [data-nav="setup"] (⚙) is not visible`).toBe(true);
  for (const key of ALL_NAV) {
    expect(
      probe.counts[key],
      `W=${W}: expected exactly one [data-nav="${key}"] under #topbar-nav, found ${probe.counts[key] || 0}`,
    ).toBe(1);
  }
}

async function readNavOrder(page) {
  return page.evaluate(() => ({
    nav: Array.from(document.querySelectorAll('#topbar-nav > [data-nav]')).map((el) => el.dataset.nav),
    dropdown: Array.from(document.querySelectorAll('#nav-more-dropdown > [data-nav]')).map((el) => el.dataset.nav),
  }));
}

// Compares two pages that were reached differently (40 resizes vs a direct load), so both
// sides must be settled before the read. Two sources of transient width, both measured:
//   1. `.nav-pill { transition: all .15s }` (app.css:924) animates the pill padding when the
//      760 px breakpoint flips 14px -> 10px, so a read one frame after a resize sees interpolated
//      pills (~11.7px each: nav 388 vs the settled 378 at a 600 px window).
//   2. `setViewportSize()` resolves before the renderer has re-laid the new size out, so a read
//      one frame later can still see the previous width's fit (measured: the 320 px fit's four
//      moved pills still in the dropdown).
// Neither is a feedback loop: waiting for the running transitions and then requiring the bar's
// and the nav's widths to hold still across frames converges on both pages.
async function settleTopbar(page) {
  await page.evaluate(async () => {
    if (document.fonts && document.fonts.ready) await document.fonts.ready;
    for (let i = 0; i < 200; i++) {
      const pending = document.getAnimations()
        .filter((a) => a.transitionProperty && a.playState !== 'finished');
      if (!pending.length) break;
      await Promise.all(pending.map((a) => a.finished.catch(() => {})));
    }
    const topbar = document.getElementById('topbar');
    const nav = document.getElementById('topbar-nav');
    let last = '';
    let stable = 0;
    for (let i = 0; i < 120 && stable < 4; i++) {
      window.TopbarPriorityNav.fit();
      const now = `${topbar.clientWidth}|${nav.offsetWidth}`;
      stable = now === last ? stable + 1 : 0;
      last = now;
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
  });
}

// The widths the verdict depends on. It is only ever used in a failure message: the assertion
// itself is the DOM order, because equal order is what "no churn" means; the
// widths are what makes a mismatch readable.
async function topbarGeometry(page) {
  return page.evaluate(() => {
    const topbar = document.getElementById('topbar');
    const nav = document.getElementById('topbar-nav');
    const left = topbar.querySelector('.topbar-left');
    const right = topbar.querySelector('.topbar-right');
    const cs = getComputedStyle(topbar);
    const queue = document.getElementById('topbar-queue-btn');
    const result = window.TopbarPriorityNav.fit();
    const pill = nav.querySelector('.nav-pill');
    const pillCs = pill ? getComputedStyle(pill) : null;
    return {
      fit: result,
      navChildren: Array.from(nav.children)
        .map((el) => `${el.id || el.dataset.nav || el.tagName}:${el.offsetWidth}`),
      navScrollWidth: nav.scrollWidth,
      pillPadding: pillCs ? `${pillCs.paddingLeft}/${pillCs.paddingRight}` : 'none',
      topbarClientWidth: topbar.clientWidth,
      innerWidth: window.innerWidth,
      padding: `${parseFloat(cs.paddingLeft)}/${parseFloat(cs.paddingRight)}`,
      leftWidth: left.offsetWidth,
      rightWidth: right.offsetWidth,
      navWidth: nav.offsetWidth,
      queueDisplay: queue ? getComputedStyle(queue).display : 'missing',
    };
  });
}

test.describe('Topbar at narrow widths', () => {
  test('the bar never exceeds the window from 320 to 1500 px', async ({ page }) => {
    await page.setViewportSize({ width: 1500, height: 844 });
    await openCTM(page);

    for (const W of SWEEP_WIDTHS) {
      await page.setViewportSize({ width: W, height: 844 });
      // The ResizeObserver alone must land on the settled answer: no manual fit() first.
      // (Guards the 760px flip: a pill transition on padding made the observer's fit
      // measure mid-animation widths and leave an extra pill in More ▾.)
      const viaObserver = await page.evaluate(async () => {
        const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
        await frame(); await frame();
        // Wait for the topbar's width/padding transitions to settle. `document.getAnimations()`
        // also returns CSS animations declared `animation-iteration-count: infinite` — the page's
        // `spin` spinner (public/css/app.css `.spinner`) is one — whose `.finished` promise never
        // resolves, so awaiting every entry hung this evaluate until the 60 s test timeout. Only
        // finite animations can "settle"; the fit is unaffected
        // by a spinner, so filter to those.
        const finite = document.getAnimations().filter((a) => {
          const timing = a.effect && typeof a.effect.getTiming === 'function' ? a.effect.getTiming() : null;
          return !!timing && Number.isFinite(timing.iterations);
        });
        await Promise.all(finite.map((a) => a.finished.catch(() => {})));
        await frame(); await frame();
        return window.TopbarPriorityNav.movedKeys();
      });
      const viaFit = await page.evaluate(() => { window.TopbarPriorityNav.fit(); return window.TopbarPriorityNav.movedKeys(); });
      expect(viaObserver, `W=${W}: observer-driven fit ${JSON.stringify(viaObserver)} != settled fit ${JSON.stringify(viaFit)}`).toEqual(viaFit);
      assertTopbarFits(await probeTopbar(page, W), W);
    }
  });

  test('the More menu hosts the moved pills in source order and navigates', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    // The 390 px row ("Sessions, More ▾, ⚙ · 4 moved") was swept on the Sessions
    // overview. CTM restores the LAST panel the server saw (a ui_* pref), and this test's own final
    // step opens the Prompts panel — whose topbar carries two extra controls (the "Conversations"
    // util button and the Queue button), so a re-run measured a bar the expected row never describes.
    // Enter on the overview the row was measured on.
    await openCTM(page, { hash: 'sessions' });
    await page.evaluate(() => window.TopbarPriorityNav.fit());

    const movedKeys = await page.evaluate(() => window.TopbarPriorityNav.movedKeys());
    expect(movedKeys, 'moved pills at 390px').toEqual(['models', 'memda', 'codereview', 'prompts']);

    const menu = page.locator('#nav-more-dropdown');
    await page.locator('#nav-more-button').click();
    await expect(menu).toBeVisible();

    const dropdownKeys = await menu.locator('> [data-nav]').evaluateAll((els) => els.map((el) => el.dataset.nav));
    expect(dropdownKeys, 'dropdown order at 390px').toEqual([
      'prompts', 'codereview', 'memda', 'models', 'machines', 'insights', 'permissions', 'worktrees',
    ]);

    const rect = await menu.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, vw: window.innerWidth, vh: window.innerHeight };
    });
    expect(rect.left, `menu left ${rect.left} outside the viewport`).toBeGreaterThanOrEqual(0);
    expect(rect.right, `menu right ${rect.right} past viewport width ${rect.vw}`).toBeLessThanOrEqual(rect.vw);
    expect(rect.top, `menu top ${rect.top} above the viewport`).toBeGreaterThanOrEqual(0);
    expect(rect.bottom, `menu bottom ${rect.bottom} past viewport height ${rect.vh}`).toBeLessThanOrEqual(rect.vh);

    const roles = await menu.locator('[data-nav="prompts"], [data-nav="codereview"], [data-nav="memda"], [data-nav="models"]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('role')));
    expect(roles, 'moved pills must carry role="menuitem"').toEqual(['menuitem', 'menuitem', 'menuitem', 'menuitem']);

    await menu.locator('[data-nav="prompts"]').click();
    await expect(page.locator('#prompts-panel')).toHaveClass(/active/);
    await expect(menu).toBeHidden();
    await expect(page.locator('#nav-more-button')).toHaveClass(/nav-more-has-active/);
    await expect(page.locator('#nav-more-button')).not.toHaveClass(/(^|\s)active(\s|$)/);
  });

  test('widening restores the pills and their attributes', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openCTM(page);
    await page.evaluate(() => window.TopbarPriorityNav.fit());
    expect(await page.evaluate(() => window.TopbarPriorityNav.movedKeys().length), 'pills moved at 390px').toBeGreaterThan(0);

    await page.setViewportSize({ width: 1500, height: 900 });
    await page.evaluate(() => window.TopbarPriorityNav.fit());

    const navKeys = await page.locator('#topbar-nav > [data-nav]').evaluateAll((els) => els.map((el) => el.dataset.nav));
    expect(navKeys.slice(0, 5), 'row order after widening').toEqual(['sessions', 'prompts', 'codereview', 'memda', 'models']);

    // `#topbar-nav > [data-nav]` is 6 long: the ⚙ (setup) pill is a direct child too,
    // so the five movable pills are its first five entries (as the 1500px test above does).
    const roles = await page.locator('#topbar-nav > [data-nav]').evaluateAll((els) => els.slice(0, 5).map((el) => el.getAttribute('role')));
    expect(roles, 'returned pills must lose the role attribute').toEqual([null, null, null, null, null]);

    const dropdownKeys = await page.locator('#nav-more-dropdown > [data-nav]').evaluateAll((els) => els.map((el) => el.dataset.nav));
    expect(dropdownKeys, 'static dropdown items after widening').toEqual(['machines', 'insights', 'permissions', 'worktrees']);
  });

  test('forty resizes leave no churn and no observer loop', async ({ page }) => {
    await page.setViewportSize({ width: 1500, height: 844 });
    await openCTM(page);

    let seed = 20261104;
    for (let i = 0; i < 40; i++) {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      const W = seed / 2147483648 < 0.5 ? 320 : 1500;
      await page.setViewportSize({ width: W, height: 844 });
    }
    await page.setViewportSize({ width: 600, height: 844 });
    await settleTopbar(page);
    const stormOrder = await readNavOrder(page);
    const stormGeom = await topbarGeometry(page);

    const fresh = await page.context().newPage();
    try {
      await fresh.setViewportSize({ width: 600, height: 844 });
      await openCTM(fresh);
      await settleTopbar(fresh);
      const freshOrder = await readNavOrder(fresh);
      const freshGeom = await topbarGeometry(fresh);
      expect(
        stormOrder,
        `order after 40 resizes ${JSON.stringify(stormOrder)} != a fresh page at 600 ${JSON.stringify(freshOrder)};`
        + ` geometry after resizes ${JSON.stringify(stormGeom)} vs fresh ${JSON.stringify(freshGeom)}`,
      ).toEqual(freshOrder);
    } finally {
      await fresh.close();
    }

    expect(stormOrder.nav.length + stormOrder.dropdown.length, 'every nav entry is somewhere in exactly one of the two containers').toBe(ALL_NAV.length);

    const growth = await page.evaluate(async () => {
      const start = window.TopbarPriorityNav.fitCount();
      await new Promise((resolve) => {
        let seen = 0;
        const tick = () => {
          seen += 1;
          if (seen >= 60) resolve();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      return window.TopbarPriorityNav.fitCount() - start;
    });
    expect(growth, `fit() ran ${growth} more times over 60 idle animation frames (an observer loop)`).toBeLessThanOrEqual(1);
  });

  test('side groups growing at runtime move pills without a manual fit', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 844 });
    await openCTM(page);
    await page.evaluate(() => window.TopbarPriorityNav.fit());
    const before = await page.evaluate(() => window.TopbarPriorityNav.movedKeys().length);

    await page.evaluate(() => {
      const owner = document.getElementById('desktop-owner-account');
      if (owner) owner.hidden = false;
      const label = document.getElementById('instance-badge-label');
      if (label) label.textContent = 'x'.repeat(60);
      const tag = document.querySelector('#topbar .app-version-update-tag');
      if (tag) tag.hidden = false;
    });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

    const after = await page.evaluate(() => window.TopbarPriorityNav.movedKeys().length);
    expect(after, `moved pills before=${before} after=${after} (the ResizeObserver did not react to the side groups)`).toBeGreaterThan(before);
    assertTopbarFits(await probeTopbar(page, 1024), 1024);
  });

  test('phone compaction at 390 and the full bar at 1280', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openCTM(page);

    // `#topbar-divider` is deliberately not in these two lists: `updateTopbarContext` sets
    // `display:none` on it on every page except Prompts, so on the default Sessions page it is
    // hidden at every width and its visibility proves nothing here. Its own check runs
    // at the bottom of this test, on the Prompts context where the app does show it.
    for (const sel of ['#topbar .logo', '#topbar .app-version', '#topbar .instance-badge-label']) {
      await expect(page.locator(sel), `${sel} must be compacted away at 390px`).toBeHidden();
    }

    // The + button's accessible name follows its context (updateTopbarContext): "New Prompt" on
    // Prompts, "New Session" elsewhere. Pin the context instead of trusting the persisted page.
    await page.evaluate(() => navTo('prompts', { skipPersist: true, skipHash: true }));
    await expect(page.locator('#topbar').getByRole('button', { name: 'New Prompt', exact: true })).toHaveCount(1);
    await page.evaluate(() => navTo('sessions', { skipPersist: true, skipHash: true }));
    const newSession = page.locator('#topbar').getByRole('button', { name: 'New Session', exact: true });
    await expect(newSession, 'the compacted + button keeps the accessible name').toHaveCount(1);
    expect(await newSession.evaluate((el) => el.id), 'the New Session accessible name resolves to the top-bar button').toBe('topbar-new-session-btn');
    await expect(page.locator('#topbar-new-session-btn .topbar-btn-label')).toBeHidden();

    await expect(page.locator('#instance-badge')).toBeVisible();
    await page.locator('#instance-badge').click();
    await expect(page.locator('#instance-profile-menu'), 'the dot still opens the instance menu').toBeVisible();

    await page.setViewportSize({ width: 1280, height: 900 });
    for (const sel of ['#topbar .logo', '#topbar .app-version', '#topbar .instance-badge-label']) {
      await expect(page.locator(sel), `${sel} must be visible again at 1280px`).toBeVisible();
    }
    await expect(page.locator('#topbar-new-session-btn .topbar-btn-label')).toBeVisible();

    // The divider rule, on the one context where the app shows the divider (Prompts).
    await page.evaluate(() => navTo('prompts'));
    await expect(page.locator('#topbar-divider'), '#topbar-divider must be visible at 1280px on Prompts').toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('#topbar-divider'), '#topbar-divider must be compacted away at 390px on Prompts').toBeHidden();
    await page.setViewportSize({ width: 1280, height: 900 });
    await expect(page.locator('#topbar-divider'), '#topbar-divider must come back at 1280px on Prompts').toBeVisible();
  });
});

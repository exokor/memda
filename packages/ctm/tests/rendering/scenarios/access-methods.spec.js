'use strict';
// Acceptance cases for this group, including the phone geometry — the browser proof for the
// "Access methods" group on TWO real dev
// instances, side by side: one normal box and one outbound-only box.
//
// This scenario STARTS NOTHING ITSELF. Two already-running dev instances are named by environment:
//
//   ACCESS_METHODS_NORMAL_URL    e.g. http://localhost:4752   (bash tools/dev.sh --fresh)
//   ACCESS_METHODS_OUTBOUND_URL  e.g. http://localhost:4315   (a second --fresh instance with
//                                 outbound-only turned on: POST /api/machine-self {"outboundOnly":true}
//                                 then `bash tools/dev.sh --reuse` for the same data dir)
//
// When either is unset the whole file is SKIPPED with the message below, so a normal render run (and
// CI) never runs it by accident. Run it deliberately, from packages/ctm:
//
//   ACCESS_METHODS_NORMAL_URL=http://localhost:4752 ACCESS_METHODS_OUTBOUND_URL=http://localhost:4315 \
//     npx playwright test --project=full --config tests/rendering/playwright.config.js \
//     scenarios/access-methods.spec.js
//
// (The shared config's globalSetup still boots its own throwaway render pair — that is the harness,
// not this spec; this spec navigates only to the two env URLs and never touches getBaseURL().)

const { test, expect } = require('@playwright/test');
const { installRenderIsolation } = require('../helpers/terminal-helpers');

installRenderIsolation(test);

const NORMAL_URL = (process.env.ACCESS_METHODS_NORMAL_URL || '').replace(/\/+$/, '');
const OUTBOUND_URL = (process.env.ACCESS_METHODS_OUTBOUND_URL || '').replace(/\/+$/, '');
const HAVE_URLS = Boolean(NORMAL_URL && OUTBOUND_URL);

test.skip(!HAVE_URLS,
  'access-methods.spec.js: set ACCESS_METHODS_NORMAL_URL and ACCESS_METHODS_OUTBOUND_URL to two '
  + 'running dev instances (bash tools/dev.sh) — this scenario starts nothing itself, so it is '
  + 'skipped whenever they are unset and never runs in CI by accident.');

const MODE_LAN = 'On my home network (LAN): connect both ways';
const MODE_AWAY = 'Away from home: outbound only (no tunnel)';
const BLOCKED_CHIP = 'Blocked by outbound-only';
// The rows outbound-only blocks, by descriptor id (labels come from the descriptor).
// Four of these always read blocked while the fact is in force (lib/access-methods.js:275/291/305/319).
// `tailnet_bind` is gated one step further: it reads blocked only when the box is bound (or served)
// NON-loopback — `state: blockedBy ? 'blocked' : state` with `blockedBy = inForce && bindNonLoopback`
// (lib/access-methods.js:255-256). `tools/dev.sh` hard-codes CTM_HOST=127.0.0.1 (dev.sh:612/694), so a
// dev instance is loopback-bound and that row reads "Off", NOT "Blocked". The acceptance wording
// ("Tailnet … as Blocked by outbound-only") is written for a non-loopback box; this spec therefore
// asserts the contract rather than a fixed five: blocked iff the descriptor's own bind class says so.
const BLOCKED_METHOD_IDS = ['tailnet_bind', 'lan_listener', 'mdns', 'relay', 'dev_tunnel'];
const GROUP = '[data-access-group="methods"]';

/** The descriptor the card itself renders from, straight from the instance under test. */
async function fetchDescriptor(request, base) {
  const res = await request.get(base + '/api/access-methods');
  expect(res.ok(), 'GET ' + base + '/api/access-methods').toBeTruthy();
  return res.json();
}

/** Which of BLOCKED_METHOD_IDS the descriptor says are blocked by outbound-only (see the note above). */
function expectedBlockedIds(descriptor) {
  const ids = BLOCKED_METHOD_IDS.filter((id) => id !== 'tailnet_bind');
  const tailnet = (Array.isArray(descriptor.methods) ? descriptor.methods : []).find((m) => m && m.id === 'tailnet_bind');
  const detail = (tailnet && tailnet.detail) || {};
  const nonLoopback = detail.boundClass !== 'loopback' || detail.servedClass !== 'loopback';
  if (nonLoopback) ids.unshift('tailnet_bind');
  return ids;
}

/** Every method row is present, and its chip agrees with the descriptor's blocked set. */
async function expectBlockedSet(card, descriptor) {
  const adv = await openAdvanced(card);
  const blocked = expectedBlockedIds(descriptor);
  for (const id of BLOCKED_METHOD_IDS) {
    const row = adv.locator('.access-methods-row[data-access-method="' + id + '"]');
    await expect(row, id + ' row present').toHaveCount(1);
    const chip = row.locator('.access-methods-chip');
    if (blocked.includes(id)) await expect(chip, id + ' blocked').toHaveText(BLOCKED_CHIP);
    else await expect(chip, id + ' not blocked').not.toHaveText(BLOCKED_CHIP);
  }
}

/** The desktop page has booted far enough to own a live state object and a nav. */
async function waitForApp(page) {
  // Condition wait, not a fixed sleep: the desktop page is ready once it owns a live state
  // object AND a nav. (The former 300 ms waitForTimeout was a TM-1 timing site.)
  await page.waitForFunction(() => !!window._ctmState && typeof navTo === 'function', null, { timeout: 60000 });
}

/** Open the desktop Machines page and return the self card locator (the one card whose access group is /api/access-methods with no ?machine=). */
async function openDesktopSelfCard(page, base) {
  await page.goto(base + '/index.html', { waitUntil: 'domcontentloaded' });
  await waitForApp(page);
  await page.evaluate(() => { if (typeof navTo === 'function') navTo('machines'); });
  const card = page.locator('.machine-page-self');
  await card.waitFor({ state: 'attached', timeout: 60000 });
  return card;
}

/** Open the phone More tab's Machines section and return the self card locator.
 *  `/m/` has no `window._ctmState` (that global is the desktop app's), so readiness is the tab bar. */
async function openPhoneSelfCard(page, base) {
  await page.goto(base + '/m/', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-tab="more"]', { timeout: 60000 });
  await page.locator('[data-tab="more"]').click();
  const card = page.locator('#more-content .mp-self');
  await card.waitFor({ state: 'attached', timeout: 60000 });
  return card;
}

/** Expand the card's Access section, then wait for the mounted group (it is '' until the first load lands). */
async function openAccessSection(card) {
  const details = card.locator('details[data-section="access"]');
  await details.waitFor({ state: 'attached', timeout: 60000 });
  const open = await details.evaluate((d) => d.hasAttribute('open'));
  if (!open) await details.locator('> summary').click();
  await card.locator(GROUP).waitFor({ state: 'attached', timeout: 60000 });
}

/** Open the Advanced fold and return its rows locator. */
async function openAdvanced(card) {
  const adv = card.locator('[data-access-advanced]');
  const open = await adv.evaluate((d) => d.hasAttribute('open'));
  if (!open) await adv.locator('> summary').click();
  return adv;
}

/** The current mode option carries this label. */
async function expectCurrentMode(card, label) {
  const current = card.locator('.access-methods-mode-option[data-current="true"]');
  await expect(current).toHaveCount(1);
  await expect(current.locator('.access-methods-mode-label')).toHaveText(label);
}

/** Click every visible notice's dismiss control; assert the dismissal is stored and survives a reload. */
async function dismissEveryNoticeAndReload(page, reopen, cardSel) {
  let card = page.locator(cardSel);
  const notices = card.locator('[data-access-notice]');
  const fingerprints = [];
  let guard = 0;
  while ((await notices.count()) > 0) {
    if (guard++ > 10) throw new Error('more than 10 notices on one card — refusing to loop');
    const before = await notices.count();
    fingerprints.push(await notices.first().getAttribute('data-fingerprint'));
    await notices.first().locator('[data-access-dismiss]').click();
    await expect(notices).toHaveCount(before - 1);
  }

  const stored = await page.evaluate(() => {
    try { return JSON.parse(localStorage.getItem('ctm.accessMethods.dismissed') || '{}'); }
    catch (error) { return null; }
  });
  for (const fp of fingerprints) {
    expect(stored, 'the dismissal store must exist once something was dismissed').not.toBeNull();
    expect(Object.prototype.hasOwnProperty.call(stored, fp), 'dismissed fingerprint ' + fp).toBe(true);
  }

  await page.reload({ waitUntil: 'domcontentloaded' });
  card = await reopen();
  await openAccessSection(card);
  await expect(card.locator('[data-access-notice]'), 'a dismissed notice must not come back').toHaveCount(0);
}

/** At a phone width: no sideways scroll, and every button in the group is at least 44 px tall. */
async function expectPhoneGeometry(page, card) {
  const geom = await page.evaluate(() => {
    const de = document.documentElement;
    const group = document.querySelector('[data-access-group="methods"]');
    const buttons = group ? Array.from(group.querySelectorAll('button')) : [];
    return {
      scrollWidth: de.scrollWidth,
      innerWidth: window.innerWidth,
      short: buttons
        .filter((b) => b.offsetParent !== null && b.getClientRects().length > 0)
        .map((b) => ({ label: (b.textContent || b.getAttribute('aria-label') || '').trim().slice(0, 24), h: b.getBoundingClientRect().height })),
    };
  });
  expect(geom.scrollWidth, 'no horizontal scroll at 390 px').toBeLessThanOrEqual(geom.innerWidth);
  for (const b of geom.short) {
    expect(b.h, '"' + b.label + '" is at least 44 px tall').toBeGreaterThanOrEqual(44);
  }
}

test.describe('Access methods — normal box', () => {
  test('desktop: LAN mode is Current and no method is blocked', async ({ page }) => {
    const card = await openDesktopSelfCard(page, NORMAL_URL);
    await openAccessSection(card);
    await expectCurrentMode(card, MODE_LAN);
    const adv = await openAdvanced(card);
    await expect(adv.locator('.access-methods-row[data-access-state="blocked"]')).toHaveCount(0);
    await expect(adv.getByText(BLOCKED_CHIP)).toHaveCount(0);
  });

  test('desktop: every notice is dismissible and stays gone after reload', async ({ page }) => {
    let card = await openDesktopSelfCard(page, NORMAL_URL);
    await openAccessSection(card);
    await dismissEveryNoticeAndReload(page, () => openDesktopSelfCard(page, NORMAL_URL), '.machine-page-self');
  });

  test('phone: LAN mode is Current, no blocked rows, 390 px geometry', async ({ browser }) => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
    const page = await ctx.newPage();
    try {
      const card = await openPhoneSelfCard(page, NORMAL_URL);
      await openAccessSection(card);
      await expectCurrentMode(card, MODE_LAN);
      const adv = await openAdvanced(card);
      await expect(adv.locator('.access-methods-row[data-access-state="blocked"]')).toHaveCount(0);
      await expectPhoneGeometry(page, card);
    } finally {
      await ctx.close();
    }
  });

  test('phone: every notice is dismissible and stays gone after reload', async ({ browser }) => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
    const page = await ctx.newPage();
    try {
      let card = await openPhoneSelfCard(page, NORMAL_URL);
      await openAccessSection(card);
      await dismissEveryNoticeAndReload(page, () => openPhoneSelfCard(page, NORMAL_URL), '#more-content .mp-self');
    } finally {
      await ctx.close();
    }
  });
});

test.describe('Access methods — outbound-only box', () => {
  test('desktop: away mode is Current, the blocked set matches the descriptor, Pool links present', async ({ page, request }) => {
    const descriptor = await fetchDescriptor(request, OUTBOUND_URL);
    expect(descriptor.outboundOnly).toBe(true);
    expect(descriptor.mode && descriptor.mode.applied, 'the restart applied the away shape').toBe('away');
    const card = await openDesktopSelfCard(page, OUTBOUND_URL);
    await openAccessSection(card);
    await expectCurrentMode(card, MODE_AWAY);
    await expectBlockedSet(card, descriptor);
    await openAdvanced(card);
    await expect(card.locator('.access-methods-row[data-access-method="pool_links"]'), 'Pool links present').toHaveCount(1);
  });

  test('desktop: the blocked notice is dismissible and stays gone after reload', async ({ page }) => {
    let card = await openDesktopSelfCard(page, OUTBOUND_URL);
    await openAccessSection(card);
    await dismissEveryNoticeAndReload(page, () => openDesktopSelfCard(page, OUTBOUND_URL), '.machine-page-self');
  });

  test('phone: away mode is Current, blocked set, Pool links, 390 px geometry', async ({ browser, request }) => {
    const descriptor = await fetchDescriptor(request, OUTBOUND_URL);
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
    const page = await ctx.newPage();
    try {
      const card = await openPhoneSelfCard(page, OUTBOUND_URL);
      await openAccessSection(card);
      await expectCurrentMode(card, MODE_AWAY);
      await expectBlockedSet(card, descriptor);
      await openAdvanced(card);
      await expect(card.locator('.access-methods-row[data-access-method="pool_links"]'), 'Pool links present').toHaveCount(1);
      await expectPhoneGeometry(page, card);
    } finally {
      await ctx.close();
    }
  });

  test('phone: the blocked notice is dismissible and stays gone after reload', async ({ browser }) => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
    const page = await ctx.newPage();
    try {
      let card = await openPhoneSelfCard(page, OUTBOUND_URL);
      await openAccessSection(card);
      await dismissEveryNoticeAndReload(page, () => openPhoneSelfCard(page, OUTBOUND_URL), '#more-content .mp-self');
    } finally {
      await ctx.close();
    }
  });
});

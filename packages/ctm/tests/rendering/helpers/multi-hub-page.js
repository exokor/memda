'use strict';

// Multi-hub Machines page fixtures + browser helpers for the spec that drives the SHIPPED
// desktop/phone hub surface (scenarios/setup-plugin-access.spec.js). Pure move out of it — same
// code, no behaviour change; the network-access status fixtures moved with it because the batch
// reader below stubs that read too.

const { expect } = require('@playwright/test');
const { routeSetupBase } = require('./setup-route-base');
const { getBaseURL, openCTM } = require('./terminal-helpers');

const NET_METHOD = (extra) => Object.assign({
  schema: 1, pluginId: 'relay', instanceId: 'fixture-self', availability: 'available', revision: 1,
  enabled: false, enrolled: false, connector: 'stopped', service: 'stopped', reason: null,
  origin: 'https://fixture.relay.example.test', checkedAt: Date.now(),
}, extra || {});
const NET_STATES = {
  off: NET_METHOD({ enabled: false }),
  setup: NET_METHOD({ enabled: true, enrolled: false }),
  enrolled: NET_METHOD({ enabled: true, enrolled: true, connector: 'connecting' }),
  connected: NET_METHOD({ enabled: true, enrolled: true, connector: 'connected' }),
  stale: NET_METHOD({ enabled: true, enrolled: true, connector: 'stale' }),
  quota: NET_METHOD({ enabled: true, enrolled: true, reason: 'quota_exceeded' }),
  other_instance: NET_METHOD({ service: 'other_instance' }),
  unknown: NET_METHOD({ enabled: null }),
};
const NET_MIGRATION = NET_METHOD({
  enabled: true, enrolled: true, connector: 'connected', reason: 'migration_required', service: 'running',
});
const NET_ENROLLMENT_UNKNOWN = NET_METHOD({
  enabled: true, enrolled: true, connector: 'unknown', reason: 'enrollment_outcome_unknown',
});

const netStatusPayload = (method) => ({
  schema: 1, instanceId: 'fixture-self', checkedAt: Date.now(), revision: 1, methods: [method],
});

/** Stub ONLY the status read; everything else on the page stays real. */
async function stubAccessStatus(page, read) {
  await page.route('**/api/access/status*', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(netStatusPayload(read())),
  }));
}

// ── the SHIPPED multi-hub Machines controls. ───────────────────────────────────────────────
// The unit tier (tests/machine-hub-ui.test.js) proves the controller's own state machine in a vm;
// this block proves the WIRING a vm cannot: the real /index.html#machines and /m/#more pages load the
// real public/js/machine-hub-presenter.js + public/js/machine-hub-controls.js + public/css/machine-hub.css,
// mount ONE role section into the pages' OWN cards and dialogs, and answer real clicks, real Tab /
// Escape key events and real fetch. Only the API reads are stubbed (deterministic page.route fixtures
// in the app's own response shapes); no production object is replaced, re-exported or monkeypatched,
// and nothing here is a source-as-text assertion.

const MULTI_HUB_GIB = 1024 ** 3;

function multiHubJson(body, status = 200) {
  return { status, contentType: 'application/json', body: JSON.stringify(body) };
}

/** One canonical target-owned `hub` block (the shape lib/api/machines.js serves per row / selfHub). */
function multiHubBlock(overrides) {
  return Object.assign({
    configured: true,
    enabled: true,
    revision: 3,
    state: 'ready',
    historyMode: 'on-demand',
    coordinatorIds: ['box-a'],
    capabilities: ['hub-role-v1'],
    checkedAt: Date.now(),
    observed: { state: 'ready', ready: true, reason: '', observedAt: Date.now() },
  }, overrides || {});
}

/** The batch's `selfHub` half: this machine's own role, population assignment and responsibilities. */
function multiHubSelfHub(overrides) {
  return Object.assign({
    instanceId: 'hub-1',
    hub: multiHubBlock({ coordinatorIds: ['hub-1', 'box-a'] }),
    population: {
      configured: true,
      revision: 4,
      poolId: 'abcdefghijkl',
      assignment: { poolId: 'abcdefghijkl', authorityId: 'cfg-authority-1', revision: 2, coordinatorIds: ['hub-1', 'box-a'] },
    },
    responsibilities: [
      { name: 'memory-home', assigneeInstanceId: 'hub-1', revision: 2, updatedAt: 1 },
      { name: 'fleet-updates', assigneeInstanceId: 'hub-1', revision: 1, updatedAt: 1 },
    ],
    traffic: { applicationBytes: 4096, partial: true },
    bulk: { queueLength: null, diskBytes: null },
  }, overrides || {});
}

/** One canonical /api/machines row. `hub: null` is a legacy box that published no hub block. */
function multiHubRow(instanceId, hub, extra) {
  return Object.assign({
    instanceId,
    displayName: instanceId,
    health: 'reachable',
    peerCredential: 'pool',
    hub: hub === undefined ? null : hub,
  }, extra || {});
}

/**
 * The one batch fixture: FOUR enabled access hubs (this machine, box-a, box-old, box-stale) and
 * exactly TWO data coordinators, so "a third access hub is not a third coordinator" is a fact the
 * rendered DOM has to get right. box-b is the promotion target (a plain, unconfigured box).
 */
function multiHubBatch() {
  return {
    hubNetworkSuspect: false,
    machines: [
      multiHubRow('box-a', multiHubBlock({})),
      multiHubRow('box-b', multiHubBlock({ configured: false, enabled: false, revision: 3, observed: undefined })),
      multiHubRow('box-old', multiHubBlock({ capabilities: [] })),
      multiHubRow('box-stale', multiHubBlock({ observed: { state: 'ready', ready: true, reason: '', observedAt: Date.now() - 4 * 60000 } })),
      // PROBED, manifest read, no hub block published: "an older version", not "never read" — the
      // same distinction the phone-parity fixture makes. `build` is the row's own probed marker
      // (machinesVmRowProbed), so a row with no hub block is not mistaken for one nobody has read.
      multiHubRow('legacy-1', undefined, { build: { sha: 'abc1234' } }),
    ],
    selfHub: multiHubSelfHub(),
  };
}

function multiHubHostStats(instanceId) {
  const now = Date.now();
  const sample = {
    at: now, cpuPct: 12, memUsedBytes: 4 * MULTI_HUB_GIB, memTotalBytes: 16 * MULTI_HUB_GIB,
    cores: 8, load1: 0.4, diskFreeBytes: 120 * MULTI_HUB_GIB,
  };
  return { ok: true, instanceId, latest: sample, samples: [sample], history: { state: 'live', checkedAt: now, lastSampleAt: now } };
}

/** Record one REAL request (path / method / parsed body). Every case asserts on this trace. */
function multiHubRecord(trace, route) {
  const request = route.request();
  const raw = request.postData();
  const row = { path: new URL(request.url()).pathname, method: request.method(), body: raw ? JSON.parse(raw) : null };
  trace.push(row);
  return row;
}

/**
 * The page's own batch reads, stubbed deterministically (and recorded). `options.batch` republishes
 * the facts mid-case — the ONLY way a card can ever become Ready.
 */
async function stubMultiHubReads(page, options = {}) {
  const trace = [];
  const batchOf = typeof options.batch === 'function' ? options.batch : () => multiHubBatch();
  const reads = [
    [/\/api\/machines(?:\?|$)/, () => multiHubJson(batchOf())],
    [/\/api\/machine-self(?:\?|$)/, () => multiHubJson({ instanceId: 'hub-1', self: { displayName: 'This Mac', favorite: 0, hidden: 0 } })],
    [/\/api\/host\/stats(?:\?|$)/, (route) => multiHubJson(multiHubHostStats(new URL(route.request().url()).searchParams.get('machine') || 'hub-1'))],
    [/\/api\/hub-bridge\/trust(?:\?|$)/, () => multiHubJson({ default: 'ask', machines: {} })],
    [/\/api\/hub-bridge\/grants(?:\?|$)/, () => multiHubJson({ grants: [], pending: [] })],
    [/\/api\/hub-bridge\/audit(?:\?|$)/, () => multiHubJson({ lines: [], summary: null })],
  ];
  for (const [pattern, body] of reads) {
    await page.route(pattern, async (route) => {
      multiHubRecord(trace, route);
      await route.fulfill(body(route));
    });
  }
  await stubAccessStatus(page, () => NET_STATES.connected);
  await routeSetupBase(page);
  return trace;
}

/** A render-quiet barrier (two animation frames) — an event, never a sleep. */
async function multiHubSettle(page) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function openDesktopMachines(page) {
  await openCTM(page);
  await page.goto(`${getBaseURL()}/index.html#machines`);
  // Moved each card's hub role panel inside the card's collapsed "Data & role" section
  // (machines-view-model.js machinesCardShellHtml → machinesCardSectionHtml(…, 'role', …)), so the
  // panel is ATTACHED but not visible until that section is opened. Wait for the card's panel to
  // exist, open every card's role section the way a reader would (the page captures `<details open>`
  // into its own viewer store, so a later re-render keeps them open), and only then wait for the
  // panel to be VISIBLE — every assertion below then reads the same visible elements it always did.
  const panel = '#machines-panel .machine-page-card[data-machine-id="box-b"] .machine-hub-host';
  await page.waitForSelector(panel, { state: 'attached' });
  await page.evaluate(() => {
    for (const card of document.querySelectorAll('#machines-panel .machine-page-card')) {
      const role = card.querySelector('details[data-section="role"]');
      if (role && !role.open) role.open = true;
    }
  });
  await page.waitForSelector(panel, { state: 'visible' });
  // The page's OWN poll seam (the same call the existing Machines specs use): a background repaint
  // must never race the interactions under test (a repaint replaces the dialog's opener element).
  await page.evaluate(() => { if (typeof machinesPageStopPolling === 'function') machinesPageStopPolling(); });
  await multiHubSettle(page);
}

/**
 * (A) the hub dialog's VISIBLE style, read with getComputedStyle off the live overlay/card —
 * not a class-name or DOM-presence check. Both pages link ONE stylesheet for this surface
 * (public/css/machine-access.css), which `@import`s public/css/machine-hub.css (machine-access.css:17),
 * so a dialog that paints at all is proof the shared composition resolved, and the values below are
 * only producible by that shared sheet: an unstyled div is `static`, transparent and un-padded. The
 * page's own breakpoint (< 640px) decides the overlay's alignment/padding, so the phone case asserts
 * the phone branch — the desktop case the centre branch. Nothing here mutates the DOM or the styles.
 */
async function expectHubModalComputedStyle(page, options) {
  const phone = !!(options && options.phone);
  const chain = await page.evaluate(() => {
    const pathnameOf = (href) => {
      try { return new URL(href, location.href).pathname; } catch (error) { return ''; }
    };
    const sheets = Array.from(document.styleSheets);
    const access = sheets.filter((sheet) => pathnameOf(sheet.href) === '/css/machine-access.css');
    let imported = [];
    try {
      imported = access.length
        ? Array.from(access[0].cssRules).filter((rule) => rule.type === window.CSSRule.IMPORT_RULE).map((rule) => pathnameOf(rule.href))
        : [];
    } catch (error) {
      imported = []; // a cross-origin sheet would hide its rules — the assertion below then fails loudly
    }
    return {
      accessSheets: access.length,
      imported,
      directHubLink: Array.from(document.querySelectorAll('link[rel="stylesheet"]'))
        .some((link) => pathnameOf(link.getAttribute('href') || '') === '/css/machine-hub.css'),
    };
  });
  // The hub styles arrive through the shared import and ONLY through it (no second <link> the page owns).
  expect(chain.accessSheets).toBe(1);
  expect(chain.imported).toContain('/css/machine-hub.css');
  expect(chain.directHubLink).toBe(false);

  const overlay = page.locator('.machine-hub-modal');
  await expect(overlay).toHaveCSS('position', 'fixed');
  await expect(overlay).toHaveCSS('top', '0px');
  await expect(overlay).toHaveCSS('left', '0px');
  await expect(overlay).toHaveCSS('display', 'flex');
  await expect(overlay).toHaveCSS('z-index', '60');
  // The scrim is really PAINTED: an unstyled overlay computes rgba(0, 0, 0, 0).
  await expect(overlay).toHaveCSS('background-color', 'rgba(0, 0, 0, 0.55)');
  await expect(overlay).toHaveCSS('align-items', phone ? 'flex-start' : 'center');
  await expect(overlay).toHaveCSS('padding-top', phone ? '8px' : '16px');

  const card = page.locator('.machine-hub-modal-card');
  await expect(card).toHaveCSS('border-radius', '8px');
  await expect(card).toHaveCSS('border-top-width', '1px');
  await expect(card).toHaveCSS('padding-top', '14px');
  await expect(card).toHaveCSS('font-size', '13px');
  // The card's colour is a theme variable, so assert the VALUE SHAPE (opaque rgb/rgba), never a literal.
  await expect(card).toHaveCSS('background-color', /^rgba?\(/);
  const cardBox = await page.evaluate(() => {
    const el = document.querySelector('.machine-hub-modal-card');
    const style = getComputedStyle(el);
    const box = el.getBoundingClientRect();
    return { maxHeightRatio: parseFloat(style.maxHeight) / window.innerHeight, width: box.width, height: box.height };
  });
  expect(cardBox.maxHeightRatio).toBeCloseTo(phone ? 0.92 : 0.82, 2);
  expect(cardBox.width).toBeGreaterThan(0);
  expect(cardBox.height).toBeGreaterThan(0);
}

/**
 * (A) the modal's focus ring as PAINTED, sampled on the element a real Tab press just moved
 * focus to — so `:focus-visible` genuinely matches (a programmatic .focus() would not). The
 * 2px/solid/1px-offset ring is the shared sheet's own rule for `.machine-hub-btn:focus-visible` and
 * `.machine-hub-choice input:focus-visible`.
 */
async function expectHubFocusVisible(page) {
  const focus = await page.evaluate(() => {
    const el = document.activeElement;
    if (!el) return null;
    const style = getComputedStyle(el);
    return {
      id: el.id,
      inDialog: !!(el.closest && el.closest('[data-machine-hub-dialog]')),
      matched: el.matches('.machine-hub-btn, .machine-hub-choice input'),
      focusVisible: el.matches(':focus-visible'),
      outlineStyle: style.outlineStyle,
      outlineWidth: style.outlineWidth,
      outlineOffset: style.outlineOffset,
      outlineColor: style.outlineColor,
    };
  });
  expect(focus).not.toBeNull();
  expect(focus.inDialog).toBe(true);
  expect(focus.matched).toBe(true);
  expect(focus.focusVisible).toBe(true);
  expect(focus.outlineStyle).toBe('solid');
  expect(focus.outlineWidth).toBe('2px');
  expect(focus.outlineOffset).toBe('1px');
  expect(focus.outlineColor).toMatch(/^rgba?\(/);
  return focus;
}

module.exports = {
  NET_METHOD, NET_STATES, NET_MIGRATION, NET_ENROLLMENT_UNKNOWN, netStatusPayload, stubAccessStatus,
  MULTI_HUB_GIB, multiHubJson, multiHubBlock, multiHubSelfHub, multiHubRow, multiHubBatch,
  multiHubHostStats, multiHubRecord, stubMultiHubReads, multiHubSettle, openDesktopMachines,
  expectHubModalComputedStyle, expectHubFocusVisible,
};

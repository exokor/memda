// @ts-check
// A ROUTED worker
// whose served model is not the delegate pick wears the SAME amber chip the native rows wear, with one
// plain sentence as its title AND aria-label -- on the desktop sidebar AND on the real phone app.
//
// Split out of tests/rendering/scenarios/sidebar-worker-nesting.spec.js so that file stays
// under the 1500-line cap (tools/file-size-lint.js). The moved tests are unchanged; `revealSessionsSidebar`
// below is a verbatim copy of the helper the sidebar spec still uses (see its own header in that file
// for the full rationale). This file adds one phone test.
const { test, expect } = require('@playwright/test');
const { openCTM, getBaseURL, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'wait' });
});

async function revealSessionsSidebar(page) {
  await page.evaluate(() => {
    state.sidebarCollapsed = false;
    state.sidebarManuallyHidden = false;
    document.getElementById('sidebar')?.classList.remove('collapsed');
    const handle = document.getElementById('sidebar-resize');
    if (handle) handle.style.display = '';
    const welcome = document.getElementById('welcome');
    if (welcome) welcome.style.display = 'none';
    const area = document.getElementById('terminal-area');
    if (area) {
      Array.from(area.children).forEach((child) => {
        if (child.id && /-panel$/.test(child.id)) {
          child.classList.remove('active');
          child.style.display = 'none';
        }
      });
    }
  });
}

// A ROUTED worker whose
// served model is not the delegate pick wears the SAME amber chip the native rows wear, with one
// plain sentence as its title AND aria-label. Four rows, one per case: a champion
// row, an off-pick row whose basis the gate recorded (owner_words), an off-pick row with no basis
// but a recorded reason, and an override that served the recorded pick (so it is NOT off-pick).
const ROUTED_LEAD_ID = 'wp2-lead';
const ROUTED_ROWS = [
  { id: 'wp2-champion', model: 'claude-sonnet-5', label: 'Champion', champion: 'claude-sonnet-5' },
  {
    id: 'wp2-owner-words', model: 'glm-5-3', label: 'Off pick', champion: 'claude-sonnet-5',
    decision: { source: 'override', basis: 'owner_words', reason: 'owner named the model', champion_model: 'claude-sonnet-5' },
    title: 'Ran on glm-5-3, not your delegate pick claude-sonnet-5: you asked for it.',
  },
  {
    id: 'wp2-no-basis', model: 'glm-5-3', label: 'No basis', champion: 'claude-sonnet-5',
    decision: { source: 'override', basis: null, reason: 'x'.repeat(150), champion_model: 'claude-sonnet-5' },
    title: `Ran on glm-5-3, not your delegate pick claude-sonnet-5. The lead chose it: "${'x'.repeat(120)}…"`,
  },
  {
    id: 'wp2-same-as-champion', model: 'claude-sonnet-5', label: 'Same as pick', champion: 'claude-sonnet-5',
    decision: { source: 'override', basis: null, reason: 'served the recorded pick', champion_model: 'claude-sonnet-5' },
  },
];

async function seedOffPickSessions(page) {
  await page.evaluate(({ leadId, rows }) => {
    const now = Date.now();
    const area = document.getElementById('terminal-area');
    const add = (id, meta) => {
      const container = document.createElement('div');
      container.id = 'term-' + id;
      container.className = 'term-container';
      area.appendChild(container);
      state.sessions.set(id, {
        id, _id: id, container,
        meta: { id, createdAt: now, lastActivity: now, lastPtyActivity: now, ...meta },
        writer: { queue: '', followMode: true, _userScrollLocked: false },
      });
    };
    add(leadId, { label: 'Delegated worker campaign', cmd: 'claude', agentType: 'claude' });
    for (const row of rows) {
      add(row.id, {
        label: row.label, cmd: 'claude', agentType: 'claude',
        agentRole: 'worker', parentAgentSessionId: leadId, model_selected: row.model,
        ...(row.decision ? { worker_route_decision: row.decision } : {}),
      });
    }
    state.tabOrder = [leadId, ...rows.map((row) => row.id)];
    state.activeTab = leadId;
    renderSessionList(true);
    renderTabs(true);
  }, { leadId: ROUTED_LEAD_ID, rows: ROUTED_ROWS.map(({ id, model, label, decision }) => ({ id, model, label, decision })) });
}

// The composed contrast ratio of the chip's own text colour over its effective backdrop (its own
// translucent background over the nearest opaque ancestor). Legibility is measured here, never
// eyeballed, and the ancestor chain is kept as evidence.
async function chipContrast(page, rowId) {
  return page.evaluate((id) => {
    const row = document.querySelector(`#session-list .session-item[data-session-id="${id}"]`);
    const chip = row.querySelector('.model-chip');
    const parse = (css) => {
      const parts = String(css).match(/[\d.]+/g) || [];
      return { r: Number(parts[0]) || 0, g: Number(parts[1]) || 0, b: Number(parts[2]) || 0, a: parts.length > 3 ? Number(parts[3]) : 1 };
    };
    const composite = (fg, bg) => ({
      r: fg.r * fg.a + bg.r * (1 - fg.a), g: fg.g * fg.a + bg.g * (1 - fg.a), b: fg.b * fg.a + bg.b * (1 - fg.a),
      a: fg.a + bg.a * (1 - fg.a),
    });
    let backdrop = { r: 0, g: 0, b: 0, a: 0 };
    const chain = [];
    for (let node = chip; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      chain.push(`${node.tagName}.${typeof node.className === 'string' ? node.className : ''}=${style.backgroundColor}`);
      backdrop = composite(parse(style.backgroundColor), backdrop);
      if (backdrop.a >= 1) break;
    }
    backdrop = composite(backdrop, { r: 255, g: 255, b: 255, a: 1 });
    const chipBg = composite(parse(getComputedStyle(chip).backgroundColor), backdrop);
    const text = composite(parse(getComputedStyle(chip).color), chipBg);
    const luminance = ({ r, g, b }) => {
      const channel = (value) => { const c = value / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    };
    const [lighter, darker] = [luminance(text), luminance(chipBg)].sort((a, b) => b - a);
    const box = chip.getBoundingClientRect();
    // "Is the label elided?" — measured, not guessed: the chip's own width vs the width the exact
    // same markup needs with the 120px cap lifted (`scrollWidth` on this inline-box is not the
    // content advance width, so it cannot answer the question).
    const clone = chip.cloneNode(true);
    clone.style.cssText = 'position:absolute;visibility:hidden;max-width:none;overflow:visible;white-space:nowrap;left:-9999px;top:0;';
    document.body.appendChild(clone);
    const naturalWidth = clone.getBoundingClientRect().width;
    clone.remove();
    const mid = (rect) => (rect ? rect.top + rect.height / 2 : null);
    const status = row.querySelector('.status-tag');
    const close = row.querySelector('.close-btn');
    return {
      rowId: id,
      ratio: Number(((lighter + 0.05) / (darker + 0.05)).toFixed(2)),
      offPick: chip.classList.contains('model-chip--off-pick'),
      title: chip.getAttribute('title'),
      ariaLabel: chip.getAttribute('aria-label'),
      text: chip.textContent,
      width: Number(box.width.toFixed(1)),
      naturalWidth: Number(naturalWidth.toFixed(1)),
      // Elided iff the box is narrower than the text it holds.
      clipped: box.width + 0.5 < naturalWidth,
      color: getComputedStyle(chip).color,
      chipBg: getComputedStyle(chip).backgroundColor,
      // Box geometry, for the parity check against the un-changed base chip.
      maxWidth: getComputedStyle(chip).maxWidth,
      padding: getComputedStyle(chip).padding,
      display: getComputedStyle(chip).display,
      flexShrink: getComputedStyle(chip).flexShrink,
      flexWrap: getComputedStyle(chip).flexWrap,
      fontSize: getComputedStyle(chip).fontSize,
      lineHeight: getComputedStyle(chip).lineHeight,
      chain,
      hasStatus: !!status,
      hasClose: !!close,
      align: {
        chip: Number(mid(box).toFixed(2)),
        status: status ? Number(mid(status.getBoundingClientRect()).toFixed(2)) : null,
        close: close ? Number(mid(close.getBoundingClientRect()).toFixed(2)) : null,
      },
    };
  }, rowId);
}

test.describe('routed worker off-pick chip', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('four routed worker rows — champion, owner-words, no-basis, same-as-champion', async ({ page }) => {
    await seedOffPickSessions(page);
    await revealSessionsSidebar(page);
    await page.evaluate(() => { document.getElementById('sidebar')?.classList.remove('collapsed'); });

    // Every row is on screen, nested under the lead.
    for (const row of ROUTED_ROWS) {
      await expect(page.locator(`#session-list .session-item[data-session-id="${row.id}"]`)).toBeVisible();
    }

    // The two off-pick rows: amber class, exact title, same text as aria-label.
    for (const row of ROUTED_ROWS.filter((candidate) => candidate.title)) {
      const chip = page.locator(`#session-list .session-item[data-session-id="${row.id}"] .model-chip`);
      await expect(chip).toHaveClass(/model-chip--off-pick/);
      await expect(chip).toHaveAttribute('title', row.title);
      await expect(chip).toHaveAttribute('aria-label', row.title);
    }
    // The champion row and the override that served the pick are byte-identical to today.
    for (const row of ROUTED_ROWS.filter((candidate) => !candidate.title)) {
      const chip = page.locator(`#session-list .session-item[data-session-id="${row.id}"] .model-chip`);
      await expect(chip).toHaveText('claude-sonnet-5');
      await expect(chip).not.toHaveClass(/model-chip--off-pick/);
      await expect(chip).toHaveCount(1);
      expect(await chip.getAttribute('title')).toBeNull();
      expect(await chip.getAttribute('aria-label')).toBeNull();
    }

    // The sentence carries no jargon the owner would have to decode.
    for (const row of ROUTED_ROWS.filter((candidate) => candidate.title)) {
      expect(/champion|basis/i.test(row.title)).toBe(false);
    }
  });

  test('light and dark, desktop and 390px, plus the active row state', async ({ page }, testInfo) => {
    await seedOffPickSessions(page);
    await revealSessionsSidebar(page);
    await page.evaluate(() => { document.getElementById('sidebar')?.classList.remove('collapsed'); });
    const shots = [];
    const evidence = [];
    const shoot = async (name) => {
      await page.locator('#session-list').screenshot({ path: testInfo.outputPath(name) });
      shots.push(name);
    };

    for (const theme of ['light', 'dark']) {
      await page.evaluate((mode) => window.CTMTheme.apply(mode), theme);
      for (const viewport of [{ width: 1440, height: 900, tag: 'desktop' }, { width: 390, height: 844, tag: 'phone390' }]) {
        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        await page.evaluate(() => renderSessionList(true));
        await shoot(`off-pick-${viewport.tag}-${theme}.png`);

        const measured = [];
        for (const row of ROUTED_ROWS) {
          const shot = `${viewport.tag}/${theme}`;
          const chip = page.locator(`#session-list .session-item[data-session-id="${row.id}"] .model-chip`);
          await expect(chip).toBeVisible();
          const m = await chipContrast(page, row.id);
          measured.push(m);
          evidence.push({ shot, ...m });
          const where = `${row.id} in ${shot}`;
          // The amber (off-pick) chip is legible: 4.5:1 text contrast. The un-changed blue
          // .model-chip measures 4.15:1 today (pre-existing, this change does not touch it), so
          // the base rows are held to a 4.0 floor that still catches a real regression.
          expect(m.ratio, `${where} contrast (${m.color} on ${m.chipBg} over ${JSON.stringify(m.chain)})`)
            .toBeGreaterThanOrEqual(m.offPick ? 4.5 : 4.0);
          // The label never pushes the chip past its 120px cap.
          expect(m.maxWidth, `${where} max-width`).toBe('120px');
          expect(m.width, `${where} chip width`).toBeLessThanOrEqual(120.5);
          // Elision inside the sidebar is pre-existing flex behaviour: at 390px the base blue chip
          // elides its own long id too (recorded in the evidence table). This change adds no width of its
          // own, so the off-pick label is only required to be whole where the row has room -- the
          // desktop sidebar width.
          if (m.offPick && viewport.tag === 'desktop') expect(m.clipped, `${where} off-pick label elided`).toBe(false);
          // The status tag / close button still line up with the chip's centre line.
          if (m.hasStatus) expect(Math.abs(m.align.chip - m.align.status), `${where} chip/status alignment`).toBeLessThanOrEqual(3);
          if (m.hasClose) expect(Math.abs(m.align.chip - m.align.close), `${where} chip/close alignment`).toBeLessThanOrEqual(3);
          expect(m.offPick, `${where} amber class`).toBe(Boolean(row.title));
        }
        // Parity, structurally: the off-pick chip is the SAME box as the base chip in the same
        // shot (only the class/title differ), so nothing about its geometry moved.
        const [champion, offPick] = measured;
        for (const key of ['maxWidth', 'padding', 'display', 'flexShrink', 'flexWrap', 'fontSize', 'lineHeight']) {
          expect(offPick[key], `${viewport.tag}/${theme} off-pick ${key} matches the base chip`).toEqual(champion[key]);
        }
      }
    }

    // The active (selected) row state: the off-pick row is the current tab, in the dark theme.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate((id) => { state.activeTab = id; renderSessionList(true); }, 'wp2-owner-words');
    await page.evaluate(() => window.CTMTheme.apply('dark'));
    await shoot('off-pick-active-row-desktop-dark.png');
    const active = page.locator('#session-list .session-item.active[data-session-id="wp2-owner-words"] .model-chip');
    await expect(active).toHaveClass(/model-chip--off-pick/);
    const activeMeasured = await chipContrast(page, 'wp2-owner-words');
    evidence.push({ shot: 'desktop/dark-active-row', ...activeMeasured });
    expect(activeMeasured.ratio, `active row contrast (${activeMeasured.color} on ${activeMeasured.chipBg})`).toBeGreaterThanOrEqual(4.5);
    expect(activeMeasured.title).toBe(ROUTED_ROWS.find((row) => row.id === 'wp2-owner-words').title);
    expect(activeMeasured.ariaLabel).toBe(activeMeasured.title);
    expect(shots.length).toBe(5);

    // Evidence table (also printed by the runner): one line per row per shot.
    console.log(['[routed-worker-chip-evidence]', ...evidence.map((e) => JSON.stringify({
      shot: e.shot, row: e.rowId, offPick: e.offPick, text: e.text, contrast: e.ratio,
      width: e.width, naturalWidth: e.naturalWidth, clipped: e.clipped, align: e.align, title: e.title,
    }))].join('\n'));
  });
});

// ---------------------------------------------------------------------------
// The phone visual proof. The same off-pick sentence, this time on the REAL phone
// app (public/m/app.js#cardModelChip reads `card.worker_route_decision || card.meta.worker_route_decision`),
// at 390x844, light and dark. The boot mock below is the phone-boot minimum, kept local to this file the
// way mobile-program-em-door.spec.js keeps its own copy; only the standup feed varies.
async function json(route, body, status = 200) {
  await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

async function routePhone(page, sessions) {
  await page.addInitScript(() => {
    window.__CTM_MOBILE_TEST_DISABLE_SW = true;
    window.__CTM_MOBILE_TEST_DISABLE_WS = true;
  });
  const auth = {
    authenticated: true, isLoopback: false, deviceId: 'device_wp2b', tokenLabel: 'Owner iPhone',
    scopes: ['read', 'respond', 'create'], stepUpFresh: false, source: 'device-token',
  };
  await page.route('**/api/auth/me', (route) => json(route, { auth }));
  // The phone's private scope proves itself with ONE atomic /api/auth/identity read.
  await page.route('**/api/auth/identity', async (route) => {
    const headers = { ...route.request().headers() };
    delete headers['if-none-match'];
    const real = await route.fetch({ headers });
    if (!real.ok()) return route.fulfill({ response: real });
    return json(route, { ...(await real.json()), auth });
  });
  await page.route('**/api/auth/ws-ticket', (route) => json(route, { ok: true, ticket: 'ticket-wp2b', expiresAt: Date.now() + 30_000 }));
  await page.route('**/api/sessions/standup**', (route) => json(route, {
    generatedAt: new Date().toISOString(),
    counts: { total: sessions.length, running: sessions.length },
    lanes: [],
    sessions,
  }));
  await page.route('**/api/remote/status', (route) => json(route, {
    ok: true, connected: false, configured: true, current_origin: '', capabilities: { hosted_pairing: false },
    instance: { id: 'ctm_test', relay_account_id: 'acct_test', mobile_url: 'https://m.memda.sh' },
    relay: { mobile_url: 'https://m.memda.sh', status: 'local_ready', outbound_only: true },
  }));
  await page.route('**/api/phone/health', (route) => json(route, {
    ok: true, level: 'ok', state: 'ready', title: 'Phone ready', message: 'Direct browser access ready.',
    diagnostic_level: 'ok', can_act_now: true, blocking_sections: [], degraded_enhancements: [],
    current_origin: new URL(route.request().url()).origin, updated_at: Date.now(),
    auth: { authenticated: true, is_loopback: false, device_id: auth.deviceId, scopes: auth.scopes, task_profiles: [], step_up_fresh: false },
    sections: [], actions: [],
  }));
  await page.route('**/api/session/messages**', (route) => json(route, { messages: [], nextCursor: null, hasMore: false }));
  await page.route('**/api/sessions/search**', (route) => json(route, { results: [], total: 0 }));
  await page.route('**/api/machines', (route) => json(route, []));
  await page.route('**/api/models/coding-catalog**', (route) => json(route, { providers: [], models: [] }));
  await page.route('**/api/models/coding-availability**', (route) => json(route, { providers: [], models: [] }));
  await page.route('**/api/push/settings', (route) => json(route, { enabled: false, subscriptions: [] }));
  await page.route('**/api/push/vapid-public-key', (route) => json(route, { key: '' }));
  await page.route((url) => url.pathname.startsWith('/api/') && url.pathname.endsWith('/alerts'), (route) => json(route, { alerts: [], unread: 0 }));
}

const PHONE_LEAD = 'wp2b-lead';
const PHONE_OFF_PICK_WORKER = 'wp2b-off-pick-worker';
const PHONE_CHAMPION_WORKER = 'wp2b-champion-worker';
// The exact sentence the shared helper composes (public/js/core/worker-tree.js#routedWorkerOffPickTitle):
// served = the worker's own model; expected = decision.champion_model (a phone card carries no lead meta).
const PHONE_OFF_PICK_TITLE = 'Ran on claude-sonnet-5, not your delegate pick deepseek-v4p1-flash. The lead chose it: "reads private tools tree"';

function phoneCard(id, title, extra = {}) {
  return {
    id, title, agent: 'claude', provider: 'anthropic',
    project: '/Users/test/ws/project/project-a', cwd: '/Users/test/ws/project/project-a',
    status: 'running', terminalLive: true, actionLabel: 'Open', goal: 'A goal that must not render on the row.',
    lastActivity: new Date().toISOString(), lastAgentOutputAt: new Date().toISOString(),
    ...extra,
  };
}

const PHONE_CARDS = [
  phoneCard(PHONE_LEAD, 'Delegated worker campaign'),
  phoneCard(PHONE_OFF_PICK_WORKER, 'Reads the private tools tree', {
    agentRole: 'worker', parentAgentSessionId: PHONE_LEAD, model: 'claude-sonnet-5',
    worker_route_decision: { source: 'override', basis: null, reason: 'reads private tools tree', champion_model: 'deepseek-v4p1-flash' },
  }),
  phoneCard(PHONE_CHAMPION_WORKER, 'Champion', {
    agentRole: 'worker', parentAgentSessionId: PHONE_LEAD, model: 'deepseek-v4p1-flash',
    worker_route_decision: { source: 'override', basis: null, reason: 'served the recorded pick', champion_model: 'deepseek-v4p1-flash' },
  }),
];

// WHAT the eye sees, measured in the browser rather than eyeballed. The off-pick chip's computed
// colour/border must DIFFER from the champion's, and its text must clear WCAG 2.1 AA (4.5:1) against
// the surface it actually sits on. The chip background is a translucent `color-mix`, so the ratio is
// taken against the FLATTENED stack: the element's own background composited over every ancestor,
// outermost last. Chrome serializes a resolved `color-mix` as `color(srgb r g b / a)`, not `rgba()`,
// so both spellings are parsed -- an unparsed `transparent` would otherwise read as opaque black and
// quietly invert the ratio.
function phoneChipPaint(el) {
  const parse = (value) => {
    const text = String(value).trim();
    const rgb = text.match(/^rgba?\(([^)]+)\)$/);
    if (rgb) {
      const parts = rgb[1].split(/[\s,/]+/).filter(Boolean).map(Number);
      return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
    }
    const srgb = text.match(/^color\(srgb\s+([^)]+)\)$/);
    if (srgb) {
      const [channels, alpha] = srgb[1].split('/').map((part) => part.trim());
      const parts = channels.split(/\s+/).map(Number);
      return { r: parts[0] * 255, g: parts[1] * 255, b: parts[2] * 255, a: alpha === undefined ? 1 : Number(alpha) };
    }
    return { r: 0, g: 0, b: 0, a: 0 };
  };
  const over = (top, under) => ({
    r: top.r * top.a + under.r * (1 - top.a),
    g: top.g * top.a + under.g * (1 - top.a),
    b: top.b * top.a + under.b * (1 - top.a),
  });
  const layers = [];
  for (let node = el; node; node = node.parentElement) {
    const paint = parse(getComputedStyle(node).backgroundColor);
    if (paint.a > 0) layers.push(paint);
  }
  let bg = { r: 255, g: 255, b: 255 };
  for (let i = layers.length - 1; i >= 0; i -= 1) bg = over(layers[i], bg);
  const luminance = (colour) => {
    const channel = (v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(colour.r) + 0.7152 * channel(colour.g) + 0.0722 * channel(colour.b);
  };
  const style = getComputedStyle(el);
  const fg = over(parse(style.color), bg);
  const lighter = Math.max(luminance(fg), luminance(bg));
  const darker = Math.min(luminance(fg), luminance(bg));
  return {
    text: el.textContent,
    color: style.color,
    borderColor: style.borderTopColor,
    background: `rgb(${Math.round(bg.r)}, ${Math.round(bg.g)}, ${Math.round(bg.b)})`,
    ratio: Number(((lighter + 0.05) / (darker + 0.05)).toFixed(2)),
  };
}

// The phone shell the render harness SERVES does not expose the app's own theme entry point --
// measured on /m/ as `typeof window.CTCMobileTheme === 'undefined'` (public/m/index.html defines it,
// so the harness is serving a different shell). The theme is therefore applied the way this repo's
// other render specs do it, through the very attribute the phone's stylesheet keys its token blocks
// on (public/m/app.css `:root, html[data-theme="dark"]` / `html[data-theme="light"]`), plus the
// `color-scheme` the app's own bootstrap sets alongside it.
async function setPhoneTheme(page, mode) {
  await page.evaluate((value) => {
    const root = document.documentElement;
    root.dataset.themeMode = value;
    root.dataset.theme = value;
    root.style.colorScheme = value;
  }, mode);
}

test.describe('phone home card off-pick chip', () => {
  test('the off-pick worker card wears the amber chip with the exact sentence, light and dark', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await routePhone(page, PHONE_CARDS);
    await page.goto(`${getBaseURL()}/m/`);
    await expect(page.locator('#status-content .section-block').first()).toBeVisible();

    const chip = page.locator(`#status-content .session-row[data-open-session="${PHONE_OFF_PICK_WORKER}"] .model-chip`);
    await expect(chip).toHaveCount(1);
    await expect(chip).toBeVisible();
    await expect(chip).toHaveClass(/model-chip--off-pick/);
    await expect(chip).toHaveAttribute('title', PHONE_OFF_PICK_TITLE);
    await expect(chip).toHaveAttribute('aria-label', PHONE_OFF_PICK_TITLE);

    // The champion worker served the recorded pick: the plain chip, with no title at all.
    const championChip = page.locator(`#status-content .session-row[data-open-session="${PHONE_CHAMPION_WORKER}"] .model-chip`);
    await expect(championChip).toHaveCount(1);
    await expect(championChip).not.toHaveClass(/model-chip--off-pick/);
    expect(await championChip.getAttribute('title')).toBeNull();
    expect(await championChip.getAttribute('aria-label')).toBeNull();

    // Which theme the app booted into, and whether it exposes its own entry point
    // (public/m/index.html sets window.CTCMobileTheme) -- evidence, not a guess.
    console.log(`[routed-worker-phone-boot] ${JSON.stringify(await page.evaluate(() => ({
      hasThemeApi: typeof window.CTCMobileTheme,
      theme: document.documentElement.dataset.theme,
      themeMode: document.documentElement.dataset.themeMode,
      url: location.href,
      scripts: document.scripts.length,
    })))}`);

    // "Readable or elided at 390px?" -- measured, not eyeballed. The phone chip is styled
    // `white-space: normal; overflow-wrap: anywhere` (public/m/app.css), so a long model name WRAPS
    // inside the context band instead of being clipped; scrollWidth never exceeds the client box.
    const measured = await chip.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(el);
      const style = getComputedStyle(el);
      return {
        text: el.textContent,
        boxWidth: Number(box.width.toFixed(1)),
        boxHeight: Number(box.height.toFixed(1)),
        textWidth: Number(range.getBoundingClientRect().width.toFixed(1)),
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        whiteSpace: style.whiteSpace,
        overflowWrap: style.overflowWrap,
        textOverflow: style.textOverflow,
        display: style.display,
        background: style.backgroundColor,
      };
    });
    console.log(`[routed-worker-phone-chip] ${JSON.stringify(measured)}`);
    expect(measured.text.trim().length).toBeGreaterThan(0);
    expect(measured.scrollWidth).toBeLessThanOrEqual(measured.clientWidth + 1);

    // The amber variant has to actually PAINT, or the class is decoration: `public/m/app.css`
    // `.session-context .model-chip--off-pick` is what makes the worker's chip differ from the
    // champion's, and the `--amber` token flips with the theme, so both themes are measured.
    const themes = [
      { name: 'light', shot: testInfo.outputPath('phone-app-off-pick-light.png') },
      { name: 'dark', shot: testInfo.outputPath('phone-app-off-pick-dark.png') },
    ];
    const paints = {};
    for (const theme of themes) {
      await setPhoneTheme(page, theme.name);
      paints[theme.name] = {
        offPick: await chip.evaluate(phoneChipPaint),
        champion: await championChip.evaluate(phoneChipPaint),
      };
      console.log(`[routed-worker-phone-chip:${theme.name}] ${JSON.stringify(paints[theme.name])}`);
      await page.screenshot({ path: theme.shot });
    }
    for (const theme of themes) {
      const { offPick, champion } = paints[theme.name];
      expect(offPick.color, `${theme.name}: off-pick chip text colour`).not.toBe(champion.color);
      expect(offPick.borderColor, `${theme.name}: off-pick chip border colour`).not.toBe(champion.borderColor);
      expect(offPick.background, `${theme.name}: off-pick chip background`).not.toBe(champion.background);
      expect(
        offPick.ratio,
        `${theme.name}: off-pick chip contrast ${offPick.color} on ${offPick.background}`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });
});

// @ts-check

const { test, expect } = require('@playwright/test');
const {
  getBaseURL,
  openCTM,
  createSession,
  waitForTerminalOutput,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');
const { fulfillPagedCodingCatalog } = require('../helpers/paged-registry');
const { installMemdaHistoryAdmission, swallowMemdaHistoryRequests } = require('../helpers/memda-history');

installRenderIsolation(test);

async function json(route, body, status = 200) {
  await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

async function routeSetupApis(page) {
  await page.route('**/api/setup/status', (route) => json(route, {
    has_api_key: true,
    memda_provider: 'anthropic',
    memda_model: 'claude-3-5-sonnet',
    owner_name: '',
    version: 'test',
  }));
  await page.route('**/api/setup/providers', (route) => json(route, {
    default_provider: 'anthropic',
    providers: [
      { type: 'anthropic', enabled: true, has_key: true, model: 'claude-3-5-sonnet', auth_method: 'api_key', status: 'healthy' },
    ],
  }));
  await page.route('**/api/setup/detect-key?**', (route) => json(route, { found: false }));
  await page.route('**/api/setup/embeddings', (route) => json(route, { providers: [], activeProvider: null }));
  await page.route('**/api/hooks/status?**', (route) => json(route, { global: {} }));
  await page.route('**/api/memda/mcp/integrations', (route) => json(route, { data: [], memdaPort: 4121 }));
  await page.route(/\/api\/memda\/gws\/accounts(?:\?.*)?$/, (route) => json(route, { accounts: [] }));
}

async function setThemeViaApi(page, mode) {
  const response = await page.request.put(`${getBaseURL()}/api/settings`, {
    data: { ui_theme_mode: mode },
  });
  expect(response.ok()).toBeTruthy();
}

async function getStoredTheme(page) {
  const response = await page.request.get(`${getBaseURL()}/api/settings?key=ui_theme_mode`);
  expect(response.ok()).toBeTruthy();
  return (await response.json()).value;
}

async function waitForTheme(page, theme) {
  await page.waitForFunction((expected) => {
    return document.documentElement.dataset.theme === expected;
  }, theme);
}

async function takeShot(page, testInfo, name, locator = null) {
  const path = testInfo.outputPath(name);
  if (locator) {
    await page.locator(locator).screenshot({ path });
  } else {
    await page.screenshot({ path, fullPage: false });
  }
  console.log(`[theme-screenshot] ${path}`);
}

function parseCssColor(value) {
  const color = String(value || '').trim();
  const rgb = color.match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
  if (rgb) return rgb.slice(1, 4).map((part) => Number(part));
  const hex = color.match(/^#([0-9a-f]{6})$/i);
  if (!hex) return null;
  const raw = hex[1];
  return [raw.slice(0, 2), raw.slice(2, 4), raw.slice(4, 6)].map((part) => Number.parseInt(part, 16));
}

function relativeLuminance([r, g, b]) {
  return [r, g, b]
    .map((channel) => {
      const normalized = channel / 255;
      return normalized <= 0.03928
        ? normalized / 12.92
        : ((normalized + 0.055) / 1.055) ** 2.4;
    })
    .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
}

function contrastRatio(foreground, background) {
  const fg = parseCssColor(foreground);
  const bg = parseCssColor(background);
  expect(fg, `parse foreground ${foreground}`).toBeTruthy();
  expect(bg, `parse background ${background}`).toBeTruthy();
  const lighter = Math.max(relativeLuminance(fg), relativeLuminance(bg));
  const darker = Math.min(relativeLuminance(fg), relativeLuminance(bg));
  return (lighter + 0.05) / (darker + 0.05);
}

function expectContrastAtLeast(label, foreground, background, minimum) {
  expect(
    contrastRatio(foreground, background),
    `${label}: ${foreground} on ${background}`,
  ).toBeGreaterThanOrEqual(minimum);
}

function expectLuminanceBelow(label, color, maximum) {
  const rgb = parseCssColor(color);
  expect(rgb, `parse ${label} ${color}`).toBeTruthy();
  expect(relativeLuminance(rgb), `${label}: ${color}`).toBeLessThan(maximum);
}

function expectLuminanceGap(label, brighter, darker, minimumGap) {
  const brightRgb = parseCssColor(brighter);
  const darkRgb = parseCssColor(darker);
  expect(brightRgb, `parse ${label} brighter ${brighter}`).toBeTruthy();
  expect(darkRgb, `parse ${label} darker ${darker}`).toBeTruthy();
  expect(
    relativeLuminance(brightRgb) - relativeLuminance(darkRgb),
    `${label}: ${brighter} should stay visibly brighter than ${darker}`,
  ).toBeGreaterThanOrEqual(minimumGap);
}

async function mountSyntheticMemdaSession(page, id) {
  await page.route('**/api/models/coding-catalog**', (route) => fulfillPagedCodingCatalog(route, {
    source: 'catalog',
    providers: [],
    models: [],
    counts: { models: 0, providers: 0, configured_routes: 0, live: 0 },
  }));
  await page.evaluate((sessionId) => {
    const state = window._ctmState;
    const container = document.createElement('div');
    container.className = 'memda-session';
    container.id = 'memda-session-' + sessionId;
    document.getElementById('terminal-area').appendChild(container);
    state.sessions.set(sessionId, {
      meta: {
        label: 'Memda Light Theme',
        cwd: '/tmp/theme-light',
        type: 'memda',
        agentType: 'memda',
        model_id: 'theme-test-model',
        model_provider: 'test',
      },
      container,
      memdaState: null,
    });
    if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(sessionId)) state.tabOrder.push(sessionId);
    window.MemdaSession.renderSession(sessionId);
    window.__admitMemdaHistory({
      id: sessionId,
      messages: [
        { role: 'user', content: 'Check the light theme.', uuid: 'theme-prompt', parentUuid: null },
        { role: 'assistant', content: 'The Memda session chrome is using semantic theme tokens.', uuid: 'theme-answer', parentUuid: 'theme-prompt' },
      ],
    });
    window.activateTab(sessionId);
  }, id);
}

async function mountSyntheticConversation(page, id) {
  await page.evaluate((sessionId) => {
    const host = document.createElement('div');
    host.id = sessionId + '-host';
    host.className = 'term-container active';
    host.dataset.sessionId = sessionId;
    host.style.cssText = 'width:min(1120px, calc(100vw - 40px));height:420px;position:relative;margin:12px auto;';

    const convView = window.createConversationView(sessionId);
    convView.style.display = 'flex';
    convView.style.height = '100%';
    convView.style.width = '100%';
    host.appendChild(convView);
    document.getElementById('terminal-area').appendChild(host);

    window.populateConversationView(convView, [
      { type: 'summary', data: { text: 'Session setup and context', parentUuid: 'theme-setup' }, timestamp: '2026-05-14T12:00:00Z' },
      {
        type: 'user',
        data: {
          text: 'This prompt should stay readable in light mode instead of sitting on a dark card.',
          parentUuid: 'theme-user',
        },
        timestamp: '2026-05-14T12:01:00Z',
      },
      {
        type: 'assistant',
        data: {
          text: 'Conversation cards use semantic light surfaces, strong text contrast, and subtle borders.',
          parentUuid: 'theme-assistant',
        },
        timestamp: '2026-05-14T12:01:02Z',
      },
    ]);
  }, id);
}

test.describe('CTM theme preference', () => {
  test('defaults to dark, saves light mode in DB, and syncs across browser windows', async ({ page, context }, testInfo) => {
    test.setTimeout(90000);
    await routeSetupApis(page);
    await setThemeViaApi(page, 'dark');
    await openCTM(page);
    await expect.poll(async () => page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
    await takeShot(page, testInfo, 'theme-01-default-dark.png');

    await page.evaluate(() => { window.location.hash = '#setup'; });
    await page.waitForSelector('#setup-panel.active');
    await page.locator('#setup-panel .setup-tab[data-tab="advanced"]').click();
    await expect(page.locator('#setup-appearance-card')).toBeVisible();
    await takeShot(page, testInfo, 'theme-02-setup-dark.png', '#setup-panel');

    const secondPage = await context.newPage();
    await openCTM(secondPage);
    await expect.poll(async () => secondPage.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');

    await page.locator('[data-theme-mode-option="light"]').click();
    await waitForTheme(page, 'light');
    await waitForTheme(secondPage, 'light');
    await expect.poll(async () => getStoredTheme(page)).toBe('light');
    await expect(page.locator('[data-theme-mode-option="light"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#setup-appearance-theme-status')).toHaveAttribute('data-state', /saved/i);
    await takeShot(page, testInfo, 'theme-03-setup-light.png', '#setup-panel');
    const lightPalette = await page.evaluate(() => {
      const root = getComputedStyle(document.documentElement);
      return {
        bg: root.getPropertyValue('--bg').trim(),
        fg: root.getPropertyValue('--fg').trim(),
        dim: root.getPropertyValue('--fg-dim').trim(),
        muted: root.getPropertyValue('--fg-muted').trim(),
        accent: root.getPropertyValue('--accent').trim(),
        accentFg: root.getPropertyValue('--accent-fg').trim(),
      };
    });
    expectContrastAtLeast('light primary text', lightPalette.fg, lightPalette.bg, 7);
    expectContrastAtLeast('light secondary text', lightPalette.dim, lightPalette.bg, 4.5);
    expectContrastAtLeast('light muted text', lightPalette.muted, lightPalette.bg, 4.5);
    expectContrastAtLeast('light accent button text', lightPalette.accentFg, lightPalette.accent, 4.5);

    await page.locator('#global-feedback-btn').click();
    await expect(page.locator('#feedback-modal.active')).toBeVisible();
    await takeShot(page, testInfo, 'theme-04-feedback-light.png', '#feedback-modal');
    await page.locator('#feedback-modal [data-action="close"]').click();

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window._ctmState?.ws?.readyState === 1);
    await waitForTheme(page, 'light');
    await expect.poll(async () => page.evaluate(() => localStorage.getItem('ctm.theme.mode'))).toBe('light');

    await secondPage.close();
  });

  test('themes terminal, app chrome, and Memda sessions in light mode', async ({ page }, testInfo) => {
    test.setTimeout(90000);
    await setThemeViaApi(page, 'light');
    await installMemdaHistoryAdmission(page);
    await swallowMemdaHistoryRequests(page);
    await openCTM(page);
    await waitForTheme(page, 'light');

    const sessionId = await createSession(page, 'node', ['-e', 'process.stdout.write("THEME_TERMINAL_READY\\n"); setInterval(()=>{},60000)']);
    await waitForTerminalOutput(page, 'THEME_TERMINAL_READY', { sessionId });
    const colors = await page.evaluate((sid) => {
      const body = getComputedStyle(document.body);
      const term = getComputedStyle(document.querySelector(`#term-${sid} .xterm-screen`));
      const topbar = getComputedStyle(document.querySelector('#topbar'));
      const session = window._ctmState.sessions.get(sid);
      return {
        bodyBg: body.backgroundColor,
        terminalBg: term.backgroundColor,
        topbarBg: topbar.backgroundColor,
        theme: document.documentElement.dataset.theme,
        termThemeBg: session?.term?.options?.theme?.background || '',
        termThemeFg: session?.term?.options?.theme?.foreground || '',
        termThemeWhite: session?.term?.options?.theme?.white || '',
        termThemeBrightBlack: session?.term?.options?.theme?.brightBlack || '',
      };
    }, sessionId);
    expect(colors.theme).toBe('light');
    expect(colors.bodyBg).not.toBe(colors.terminalBg);
    expect(colors.terminalBg).toBe('rgb(255, 255, 255)');
    expect(colors.termThemeBg).toBe('#ffffff');
    expect(colors.termThemeFg).toBe('#1e293b');
    expectContrastAtLeast('light terminal text', colors.termThemeFg, colors.termThemeBg, 7);
    expectContrastAtLeast('light terminal ANSI white secondary text', colors.termThemeWhite, colors.termThemeBg, 7);
    expectContrastAtLeast('light terminal ANSI bright black muted text', colors.termThemeBrightBlack, colors.termThemeBg, 9);
    await takeShot(page, testInfo, 'theme-05-terminal-light-chrome.png');

    await page.evaluate(() => window.applyThemePreference('dark', { saveLocal: false }));
    await waitForTheme(page, 'dark');
    const darkColors = await page.evaluate((sid) => {
      const term = getComputedStyle(document.querySelector(`#term-${sid} .xterm-screen`));
      const session = window._ctmState.sessions.get(sid);
      return {
        terminalBg: term.backgroundColor,
        termThemeBg: session?.term?.options?.theme?.background || '',
      };
    }, sessionId);
    expect(darkColors.terminalBg).toBe('rgb(26, 27, 38)');
    expect(darkColors.termThemeBg).toBe('#1a1b26');
    await page.evaluate(() => window.applyThemePreference('light', { saveLocal: false }));
    await waitForTheme(page, 'light');

    await mountSyntheticMemdaSession(page, 'theme-memda-session');
    await expect(page.locator('#memda-session-theme-memda-session')).toBeVisible();
    await expect(page.locator('#memda-session-theme-memda-session')).toContainText('The Memda session chrome is using semantic theme tokens.');
    const memdaColors = await page.locator('#memda-session-theme-memda-session').evaluate((el) => {
      const shell = getComputedStyle(el);
      const input = getComputedStyle(el.querySelector('.memda-input'));
      return { shellBg: shell.backgroundColor, inputBg: input.backgroundColor };
    });
    expect(memdaColors.shellBg).not.toBe('rgb(26, 27, 38)');
    expect(memdaColors.inputBg).toBe('rgb(255, 255, 255)');
    await takeShot(page, testInfo, 'theme-06-memda-session-light.png', '#memda-session-theme-memda-session');

    await mountSyntheticConversation(page, 'theme-conversation');
    const conversation = page.locator('#theme-conversation-host .conversation-view');
    await expect(conversation).toBeVisible();
    const conversationColors = await conversation.evaluate((el) => {
      const parseColor = (value) => {
        const match = String(value || '').match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?/i);
        if (!match) return null;
        return {
          r: Number(match[1]),
          g: Number(match[2]),
          b: Number(match[3]),
          a: match[4] === undefined ? 1 : Number(match[4]),
        };
      };
      const compositeOver = (foreground, background) => {
        const fg = parseColor(foreground);
        const bg = parseColor(background);
        if (!fg || !bg || fg.a >= 1) return foreground;
        const channel = (name) => Math.round(fg[name] * fg.a + bg[name] * (1 - fg.a));
        return `rgb(${channel('r')}, ${channel('g')}, ${channel('b')})`;
      };
      // The badge background is translucent: resolve the colour actually painted under its text
      // by compositing every ancestor background up to the first opaque one.
      const effectiveBackground = (node) => {
        const layers = [];
        for (let cur = node; cur; cur = cur.parentElement) {
          const layer = parseColor(getComputedStyle(cur).backgroundColor);
          if (!layer || layer.a === 0) continue;
          layers.push(getComputedStyle(cur).backgroundColor);
          if (layer.a >= 1) break;
        }
        return layers.reduceRight((below, above) => (below ? compositeOver(above, below) : above), '');
      };
      const view = getComputedStyle(el);
      const turn = getComputedStyle(el.querySelector('.prompt-turn:not(.setup-turn)'));
      const setupTurn = getComputedStyle(el.querySelector('.prompt-turn.setup-turn'));
      const prompt = getComputedStyle(el.querySelector('.prompt-turn-prompt'));
      const text = getComputedStyle(el.querySelector('.prompt-turn-prompt .msg-text'));
      const badge = getComputedStyle(el.querySelector('.prompt-turn-badge'));
      return {
        viewBg: view.backgroundColor,
        turnBg: turn.backgroundColor,
        setupBg: setupTurn.backgroundColor,
        promptBg: prompt.backgroundColor,
        promptEffectiveBg: compositeOver(prompt.backgroundColor, turn.backgroundColor),
        textFg: text.color,
        badgeBg: effectiveBackground(el.querySelector('.prompt-turn-badge')),
        badgeFg: badge.color,
      };
    });
    expect(conversationColors.viewBg).toBe('rgb(246, 247, 249)');
    expect(conversationColors.turnBg).toBe('rgb(255, 255, 255)');
    expect(conversationColors.setupBg).toBe('rgb(251, 248, 255)');
    expect(conversationColors.promptBg).not.toBe('rgb(26, 27, 38)');
    expectContrastAtLeast('light conversation prompt text', conversationColors.textFg, conversationColors.promptEffectiveBg, 7);
    expectContrastAtLeast('light conversation badge text', conversationColors.badgeFg, conversationColors.badgeBg, 4.5);
    await takeShot(page, testInfo, 'theme-07-conversation-light.png', '#theme-conversation-host');
  });

  test('themes prompt editor writing surface in light mode', async ({ page }, testInfo) => {
    test.setTimeout(90000);
    await setThemeViaApi(page, 'light');
    await openCTM(page);
    await waitForTheme(page, 'light');

    await page.evaluate(async () => {
      window.navTo('prompts');
      await window.PE.createNewPrompt();
    });
    await page.waitForFunction(() => {
      const editor = document.getElementById('pe-editor');
      const wrapper = document.getElementById('pe-editor-wrapper');
      return editor && editor.isContentEditable && editor.offsetParent !== null &&
        wrapper && getComputedStyle(wrapper).display !== 'none';
    });

    await page.evaluate(() => {
      const editor = document.getElementById('pe-editor');
      editor.innerHTML = [
        '<ol>',
        '<li>Initial: Inflection point</li>',
        '<li><br></li>',
        '<li>Self improving LLMs</li>',
        '</ol>',
        '<blockquote>Readable prompt editor note</blockquote>',
        '<p><code>context window</code></p>',
      ].join('');
      editor.classList.remove('is-editor-empty');
      editor.focus();
    });

    const colors = await page.evaluate(() => {
      const editorEl = document.getElementById('pe-editor');
      const wrapperEl = document.getElementById('pe-editor-wrapper');
      const codeEl = editorEl.querySelector('code');
      const editor = getComputedStyle(editorEl);
      const wrapper = getComputedStyle(wrapperEl);
      const code = getComputedStyle(codeEl);
      return {
        theme: document.documentElement.dataset.theme,
        shellBg: wrapper.backgroundColor,
        paperBg: editor.backgroundColor,
        paperFg: editor.color,
        paperBorder: editor.borderColor,
        codeBg: code.backgroundColor,
        codeFg: code.color,
      };
    });

    expect(colors.theme).toBe('light');
    expect(colors.shellBg).not.toBe('rgb(23, 24, 34)');
    expect(relativeLuminance(parseCssColor(colors.shellBg))).toBeGreaterThan(0.82);
    expect(relativeLuminance(parseCssColor(colors.paperBg))).toBeGreaterThan(0.95);
    expectContrastAtLeast('prompt editor body text', colors.paperFg, colors.paperBg, 7);
    expectContrastAtLeast('prompt editor inline code text', colors.codeFg, colors.codeBg, 7);
    expect(contrastRatio(colors.paperBorder, colors.paperBg)).toBeGreaterThan(1.15);
    await takeShot(page, testInfo, 'theme-07-prompt-editor-light.png', '#prompts-panel');
  });

  // Conv view UX: the dark fact pills read at
  // ≥ 4.5:1 on the turn card (they were --fg-dim, ≈ 2.45:1). The pills are minted by the Conv view's
  // own builder (MR.createConversationTurn with the Conv options) inside a real .conversation-view.
  test('dark Conv-view fact pills meet WCAG AA contrast on the turn card', async ({ page }) => {
    test.setTimeout(90000);
    await setThemeViaApi(page, 'dark');
    await openCTM(page);
    await waitForTheme(page, 'dark');
    await mountSyntheticConversation(page, 'theme-dark-pills');
    const pills = await page.evaluate(() => {
      const view = document.querySelector('#theme-dark-pills-host .conversation-view');
      const list = view.querySelector('.conversation-turn-list') || view;
      const [turn] = window.MR.buildTurns([{
        turnId: 'dark-pills', ordinal: 1, kind: 'human', startedAtMs: 1000, endedAtMs: 418000, rowCount: 5, byteCount: 50,
        prompt: { stableKey: 'dark-pills-p', text: 'check the pills', createdAtMs: 1000, provenance: 'human' },
        entries: [
          { kind: 'assistant_reasoning', stableKey: 'dark-pills-r', text: 'thinking', createdAtMs: 2000 },
          { kind: 'context_note', stableKey: 'dark-pills-c', provenance: 'hook', text: 'note', createdAtMs: 3000 },
          { kind: 'answer', stableKeys: ['dark-pills-a'], text: 'Done.', createdAtMs: 4000, final: true, hiddenReasoningCount: 0 },
        ],
      }], { runtimeLive: false, latestTurnId: 'other', sessionId: 'theme-dark-pills' });
      list.appendChild(window.MR.createConversationTurn(turn, { expanded: false, answerPreview: true, sessionId: 'theme-dark-pills' }));
      const parse = (value) => {
        const m = String(value || '').match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?/i);
        return m ? { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] } : null;
      };
      // The painted colour under the text: composite every translucent ancestor background down to
      // the first opaque one (the page body when nothing in between is opaque).
      const effectiveBackground = (node) => {
        const layers = [];
        for (let cur = node; cur; cur = cur.parentElement) {
          const layer = parse(getComputedStyle(cur).backgroundColor);
          if (!layer || layer.a === 0) continue;
          layers.push(layer);
          if (layer.a >= 1) break;
        }
        const base = layers.pop() || { r: 0, g: 0, b: 0, a: 1 };
        const out = layers.reduceRight((below, above) => ({
          r: above.r * above.a + below.r * (1 - above.a),
          g: above.g * above.a + below.g * (1 - above.a),
          b: above.b * above.a + below.b * (1 - above.a),
        }), base);
        return `rgb(${Math.round(out.r)}, ${Math.round(out.g)}, ${Math.round(out.b)})`;
      };
      const card = list.lastElementChild;
      return Array.from(card.querySelectorAll('.prompt-turn-meta .prompt-turn-badge')).map(pill => ({
        text: pill.textContent, fg: getComputedStyle(pill).color, bg: effectiveBackground(pill),
      }));
    });
    expect(pills.map(pill => pill.text)).toEqual(['6m 57s', '1 detail', 'Thinking 1']);
    for (const pill of pills) expectContrastAtLeast(`dark conversation pill "${pill.text}"`, pill.fg, pill.bg, 4.5);
  });

  test('keeps dark terminal ANSI slots safe for Claude diff backgrounds', async ({ page }) => {
    test.setTimeout(90000);
    await setThemeViaApi(page, 'dark');
    await openCTM(page);
    await waitForTheme(page, 'dark');

    const script = [
      'process.stdout.write("\\x1b[42m" + "  1377 + border: 1px solid rgba(15,23,42,0.06);".padEnd(120, " ") + "\\x1b[0m\\r\\n");',
      'process.stdout.write("\\x1b[41m" + "  19 - var LIGHT_THEME_COLOR = \\"#eef2f6\\";".padEnd(120, " ") + "\\x1b[0m\\r\\n");',
      'process.stdout.write("ANSI_DIFF_READY\\r\\n");',
      'setInterval(() => {}, 60000);',
    ].join('');
    const sessionId = await createSession(page, 'node', ['-e', script]);
    await waitForTerminalOutput(page, 'ANSI_DIFF_READY', { sessionId });

    const terminal = await page.evaluate((sid) => {
      const session = window._ctmState.sessions.get(sid);
      const rows = [];
      const buf = session?.term?.buffer?.active;
      let addBg = null;
      let delBg = null;
      if (buf) {
        for (let i = 0; i < buf.length; i++) {
          const line = buf.getLine(i);
          const text = line ? line.translateToString(true) : '';
          rows.push(text);
          if (line && text.includes('1377 + border')) addBg = line.getCell(0)?.getBgColor?.() ?? null;
          if (line && text.includes('LIGHT_THEME_COLOR')) delBg = line.getCell(0)?.getBgColor?.() ?? null;
        }
      }
      return {
        theme: session?.term?.options?.theme || {},
        sawAdd: rows.some((row) => row.includes('1377 + border')),
        sawDelete: rows.some((row) => row.includes('LIGHT_THEME_COLOR')),
        addBg,
        delBg,
      };
    }, sessionId);

    expect(terminal.sawAdd).toBe(true);
    expect(terminal.sawDelete).toBe(true);
    expect(terminal.addBg).not.toBe(null);
    expect(terminal.delBg).not.toBe(null);

    const theme = terminal.theme;
    expectLuminanceBelow('dark ANSI green background', theme.green, 0.22);
    expectLuminanceBelow('dark ANSI red background', theme.red, 0.22);
    expectContrastAtLeast('normal ANSI green foreground', theme.green, theme.background, 3);
    expectContrastAtLeast('normal ANSI red foreground', theme.red, theme.background, 3);
    expectContrastAtLeast('default text on ANSI green background', theme.foreground, theme.green, 2.8);
    expectContrastAtLeast('default text on ANSI red background', theme.foreground, theme.red, 2.8);
    expectLuminanceGap('green ANSI bright slot', theme.brightGreen, theme.green, 0.3);
    expectLuminanceGap('red ANSI bright slot', theme.brightRed, theme.red, 0.15);
  });

  test('mobile shell loads the persisted light theme without horizontal overflow', async ({ page }, testInfo) => {
    test.setTimeout(60000);
    await setThemeViaApi(page, 'light');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => { window.__CTM_MOBILE_TEST_DISABLE_SW = true; });
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });
    await waitForTheme(page, 'light');
    await expect(page.locator('#app-title')).toHaveText('Status');
    const layout = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      themeMode: document.documentElement.dataset.themeMode,
      theme: document.documentElement.dataset.theme,
    }));
    expect(layout.themeMode).toBe('light');
    expect(layout.theme).toBe('light');
    expect(layout.scrollWidth).toBeLessThanOrEqual(layout.innerWidth + 1);
    await takeShot(page, testInfo, 'theme-08-mobile-light.png');
  });
});

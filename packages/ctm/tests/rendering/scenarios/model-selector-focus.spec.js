// @ts-check
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { test, expect } = require('@playwright/test');
const {
  createSession,
  getTerminalText,
  installRenderIsolation,
  openCTM,
  getBaseURL,
  restartServer,
  sendInput,
  switchTab,
  waitForTerminalInputAdmission,
  waitForTerminalOutput,
} = require('../helpers/terminal-helpers');
const { getServerInfo, freshServerForFile } = require('../helpers/dev-server');
const { claudeProjectDirForCwd } = require('../../../lib/resume-cwd');
const { resolveTableDbPath } = require('../../../lib/domain-db-paths');
const { domainForTable } = require('../../../lib/db-domains');
// The routed route leaf data this file's routed-continuation tests serve to the REAL CTM server
// (a fake Memda only -- the proxy, the controller, the launch, the store and the park/restore are
// production code).
const { startClaudeRoutedProvider, ROUTE_ID: ROUTED_ROUTE_ID, WIRE_MODEL_ID: ROUTED_WIRE_MODEL } =
  require('../helpers/claude-routed-provider');
const { installSessionRowRewrite, installSeededRowsRewrite, rewrittenListFrames, legacyClaudeRow, AUTHORITY_KEYS } = require('../helpers/session-row-rewrite');
const { observeSessionListFrames } = require('../helpers/session-list-frames');

installRenderIsolation(test);

test.describe('Session toolbar model selector', () => {
  let pickerPosts = [];
  let pickerRequestState = { request: null };
  // The rows seedTypedModelAuthority wrote, replayed onto every later server frame (see the helper).
  let seededRows = new Map();
  test.beforeEach(async ({ page }) => {
    pickerPosts = [];
    pickerRequestState = { request: null };
    seededRows = new Map();
    await stubPickerRoutes(page, pickerPosts, pickerRequestState);
    await installSeededRowsRewrite(page, seededRows);
    await openCTM(page);
  });

  async function createCodexFixtureSession(page, marker, createOptions = {}) {
    const scriptPath = path.join(os.tmpdir(), `ctm-codex-model-chip-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    fs.writeFileSync(scriptPath, `#!/usr/bin/env node
console.log(${JSON.stringify(marker)});
setInterval(() => {}, 1000);
`);
    fs.chmodSync(scriptPath, 0o755);
    const sid = await createSession(page, scriptPath, [], { cwd: process.cwd(), ...createOptions });
    await waitForTerminalOutput(page, marker, { sessionId: sid });
    return {
      sid,
      cleanup() {
        try { fs.unlinkSync(scriptPath); } catch {}
      },
    };
  }

  function modelChip(page, sessionId) {
    return page.locator(`.model-switch-chip[data-session-id="${sessionId}"]`);
  }

  // The picker's data comes from three endpoints (Lead rows, delegate prefs, the coding catalog) and one
  // POST; a stub keeps the hermetic render server away from `codex app-server` and Memda.
  async function stubPickerRoutes(page, posts, requestState) {
    const json = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    await page.route(/\/api\/sessions\/[^/]+\/lead-model\/options/, (route) => {
      // The settled conditional-Apply preconditions for the session this stub is answering for,
      // so the desktop lead apply still reaches the asserted POST.
      const sessionId = decodeURIComponent(new URL(route.request().url()).pathname.split('/')[3]);
      // An OpenCode 2.x tab switches model: an OpenCode tab reads the options body's
      // `opencode` block (public/js/session-model-picker.js opencodeModeOf) and its owner must name
      // `opencode`; a Codex-shaped body leaves that tab on "Loading models…". A test that seeds another
      // agent on the fixture session sets `requestState.optionsAgent` so the stub answers in that shape.
      if (requestState.optionsAgent === 'opencode') {
        return json(route, 200, {
          ok: true, agent: 'opencode', source: 'opencode-cli', not_switchable_count: null,
          expected_owner: { ctmSessionId: sessionId, agentType: 'opencode', providerSessionId: 'fixture-root', processGeneration: 1 },
          intent_revision: 0, intent: null, action_state: 'ready',
          opencode: { line: 'v2', switch_mode: 'fresh_relaunch', reason: '', process_generation: 1 },
          rows: [{ value: 'zai/glm-5.3-flash', label: 'GLM 5.3 Flash', kind: 'model', provider: 'zai' }],
        });
      }
      return json(route, 200, {
        ok: true, agent: 'codex', source: 'codex-app-server', not_switchable_count: 7,
        expected_owner: { ctmSessionId: sessionId, agentType: 'codex', providerSessionId: 'desktop-picker-thread', processGeneration: 0 },
        intent_revision: 0,
        intent: null,
        action_state: 'ready',
        rows: [
          { value: 'gpt-5.6-terra', label: 'GPT-5.6 Terra', kind: 'model', sublabel: 'fast', is_default: true },
          { value: 'gpt-5.6-sol', label: 'GPT-5.6 Sol', kind: 'model', sublabel: 'deep' },
        ],
      });
    });
    await page.route(/\/api\/sessions\/[^/]+\/lead-model\/request/, (route) => {
      if (route.request().method() === 'DELETE') {
        requestState.request = requestState.request && { ...requestState.request, phase: 'cancelled', state: 'cancelled' };
      }
      return json(route, 200, { request: requestState.request });
    });
    await page.route(/\/api\/sessions\/[^/]+\/lead-model(\?|$)/, async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      const body = JSON.parse(route.request().postData() || '{}');
      posts.push(body);
      const sessionId = decodeURIComponent(new URL(route.request().url()).pathname.split('/')[3]);
      requestState.request = { id: 'r1', ctm_session_id: sessionId, agent: 'codex', model_id: body.model_id, scope: body.scope, state: 'queued', phase: 'queued', cancellable: true, detail: '' };
      return json(route, 200, { ok: true, request: requestState.request });
    });
    await page.route(/\/api\/models\/delegate-prefs/, (route) => json(route, 200, {
      effective: { lane: 'native', model: 'gpt-5.6-terra', route_id: '', identity_id: '', display: '', source: 'vendor' },
      ladder: [{ rung: 'session', value: null }, { rung: 'default', value: null }, { rung: 'vendor', value: { lane: 'native', model: 'gpt-5.6-terra' } }],
    }));
    await page.route(/\/api\/models\/coding-catalog/, (route) => json(route, 200, {
      models: [], providers: [], next_page_token: '', total_size: 0, source: 'catalog',
    }));
  }

  function modelUsageArrow(page, sessionId) {
    return page.locator(`.model-usage-arrow[data-session-id="${sessionId}"]`);
  }

  // ---- typed model authority seeding ------------------------------------------------------------
  // The client contract: once a session
  // carries a typed `model_owner`, the raw legacy fields (`model_id`, `model_selected`,
  // `model_source`) stop painting as CURRENT. The chip and its tooltip read the typed `model_state`
  // ledger, and only while the owner four-tuple {ctmSessionId, agentType, providerSessionId,
  // processGeneration} matches the `model_owner` AND the observation health is `current` — otherwise
  // the session reads "Model unavailable".
  //
  // A render-fixture session is launched by a synthetic SCRIPT command, so its created frame carries
  // a PRESENT-but-NULL owner (lib/coding-session-model-public.js
  // decorateNativePlaceholderModelAuthority: a durable native placeholder has no live owner at all).
  // The typed path therefore takes over from the start and a legacy-only injection reads as unknown.
  // Specs that need the typed facts to paint (or the picker's conditional Apply, whose snapshot
  // requires a KNOWN owner descriptor) seed the SAME contract a real coding session ships: one owner
  // four-tuple, a CURRENT health naming that tuple, and a ledger carrying it.
  function ledgerFact(value, selectionKind, source, observedAtMs = 1000, extra = {}) {
    return Object.assign({ value, selectionKind, source, observedAtMs, providerId: null, effort: null, sourceRevision: null }, extra);
  }

  // The seeded fields are also recorded in `seededRows`, so the beforeEach row rewrite merges them
  // into every later server frame for this session: onSessionsList replaces meta from each
  // `sessions` row, and without it a late inventory frame (under load) reverted the seed mid-case
  // (cases 3 and 6 flaked that way).
  async function seedTypedModelAuthority(page, sessionId, spec) {
    const owner = spec.owner;
    const state = Object.assign({
      revision: spec.revision == null ? 1 : spec.revision,
      selection: spec.selection || null,
      resolved: spec.resolved || null,
      lastCompletedTurn: spec.lastCompletedTurn || null,
    }, owner);
    const fields = Object.assign({}, spec.meta || {}, {
      agentType: owner.agentType,
      model_owner: owner,
      // `current` REQUIRES reason === null (coding-session-model-presentation.js modelAuthority).
      model_observation_health: { status: 'current', reason: null, owner, lastSuccessRevision: state.revision },
      model_state: state,
    });
    seededRows.set(sessionId, Object.assign({}, seededRows.get(sessionId), fields));
    return page.evaluate(({ sessionId, fields }) => {
      const s = window._ctmState.sessions.get(sessionId);
      s.meta = Object.assign({}, s.meta, fields);
      window.populateModelSwitcher(sessionId);
      const view = window.CtmSessionModelPicker.leadPresentationForSession(sessionId, s.meta.model_id || '');
      return {
        modelId: view.modelId, state: view.state, authorityKnown: view.authorityKnown,
        healthStatus: view.healthStatus, typed: view.typed,
        label: view.modelId ? (window.getShortModelName(view.modelId) || view.modelId) : '',
      };
    }, { sessionId, fields });
  }

  // Provider collection/storage is exercised in integration tests. This contract exercises
  // the actual desktop DOM with the committed model-state payload for each coding harness.
  test('native model facts update four agent chips without changing their control capabilities', async ({ page }, testInfo) => {
    const fixture = await createCodexFixtureSession(page, 'NATIVE_MODEL_FACTS_READY');
    const at = 1000;
    const fact = (value, selectionKind, source, observedAtMs = at) => ({
      value, selectionKind, source, observedAtMs, providerId: null, effort: null, sourceRevision: null,
    });
    const cases = [
      { agent: 'claude', selection: fact('haiku', 'alias', 'hook:PostModelSwitch'), resolved: fact('claude-haiku-5-5', 'concrete', 'hook:PostModelSwitch'), expected: 'claude-haiku-5-5' },
      { agent: 'codex', selection: fact('gpt-6-luna', 'concrete', 'codex:thread-settings'), resolved: fact('gpt-6-luna', 'concrete', 'codex:thread-settings'), expected: 'gpt-6-luna' },
      { agent: 'gemini', turn: fact('gemini-2.5-flash', 'concrete', 'gemini:transcript-turn'), expected: 'gemini-2.5-flash' },
      { agent: 'opencode', selection: fact('custom <b>model</b>', 'concrete', 'opencode:session-store'), resolved: fact('custom <b>model</b>', 'concrete', 'opencode:session-store'), expected: 'custom <b>model</b>' },
    ];
    try {
      for (const item of cases) {
        const shown = await seedTypedModelAuthority(page, fixture.sid, {
          owner: { ctmSessionId: fixture.sid, agentType: item.agent, providerSessionId: 'fixture-root', processGeneration: 1 },
          selection: item.selection || null,
          resolved: item.resolved || null,
          lastCompletedTurn: item.turn || null,
          meta: { model_id: 'previous-model', model_source: 'db:restore', tokens: { total: 1234, ctx: 1234, window: 10000, exact: true } },
        });
        expect(shown.modelId).toBe(item.expected);
        const chip = modelChip(page, fixture.sid);
        await expect(chip).toBeVisible();
        await expect(chip).toContainText(shown.label);
        await expect(chip.locator('b')).toHaveCount(0);
        await expect(modelUsageArrow(page, fixture.sid)).toBeVisible();
        pickerRequestState.optionsAgent = item.agent;
        await chip.click();
        await expect(page.locator('.ctm-model-picker')).toBeVisible();
        if (item.agent === 'gemini') {
          await expect(page.locator('.ctm-model-picker')).toContainText(/CLI|read.only/i);
          expect(pickerPosts).toHaveLength(0);
        } else if (item.agent === 'opencode') {
          // OpenCode is no longer read-only (OpenCode 2.x can switch): the picker reads what
          // the tab can switch to. Opening it only reads; it never posts a model change.
          await expect(page.locator('.ctm-model-picker')).toContainText(/OpenCode/);
          expect(pickerPosts).toHaveLength(0);
        }
        if (item.agent === 'opencode') {
          // OpenCode is no longer a read-only native tab; with a switchable verdict the picker
          // states how the switch works (opencodeFooter). Opening it must still POST nothing.
          await expect(page.locator('.ctm-model-picker')).toContainText(/Restarts OpenCode/);
          expect(pickerPosts).toHaveLength(0);
        }
        await page.screenshot({ path: testInfo.outputPath(`native-${item.agent}-details.png`) });
        await page.keyboard.press('Escape');
      }
      const emptyLedger = await seedTypedModelAuthority(page, fixture.sid, {
        owner: { ctmSessionId: fixture.sid, agentType: 'gemini', providerSessionId: 'fixture-root', processGeneration: 1 },
        revision: 2,
        meta: { model_id: 'gemini-launch-guess' },
      });
      expect({ modelId: emptyLedger.modelId, state: emptyLedger.state }).toEqual({ modelId: null, state: 'unknown' });
      await expect(modelChip(page, fixture.sid).locator('.model-chip-lead')).toContainText('Model unavailable');
      await modelChip(page, fixture.sid).click();
      await expect(page.locator('.ctm-model-picker')).toContainText(/Model state unknown/);
      expect(pickerPosts).toHaveLength(0);
    } finally { fixture.cleanup(); }
  });

  test('renders the Codex model chip as ONE pop-up button holding only the lead span, in the tab order', async ({ page }) => {
    const fixture = await createCodexFixtureSession(page, 'MODEL_CHIP_FOCUS_READY');
    try {
      const chip = modelChip(page, fixture.sid);
      await expect(chip).toBeVisible();
      await expect(chip.locator(':scope > span')).toHaveCount(1); // lead only
      expect(await chip.evaluate((el) => el.tagName)).toBe('BUTTON');
      await expect(chip).toHaveAttribute('aria-haspopup', 'dialog');
      await expect(chip).not.toHaveAttribute('role', 'status');
      await expect(page.locator(`.model-delegate-chip[data-session-id="${fixture.sid}"]`)).toHaveCount(0);
      await expect(chip.locator('.model-chip-lead')).toBeVisible();
      await chip.focus();
      await expect(chip).toBeFocused();
    } finally {
      fixture.cleanup();
    }
  });

  // The ONLY case that can see this defect. A long DeepSeek lead name shares the chip's 260px cap with its
  // `via gateway` tag and the `3.2M · 47%` context badge; every other assertion in this file reads
  // textContent, which is identical whether the numbers are ellipsized away or not. This one measures
  // boxes in a real browser: only the model name may shrink, so the context count and percentage stay
  // visible inside the button — at a desktop width, at a narrow viewport, and after a live token repaint.
  // The narrow pass asserts the CHIP's own geometry (its box, its badge, its label's own overflow), never
  // where the chip sits in the window: that placement belongs to the session toolbar, not to this chip.
  test('session model chip: a long name ellipsizes while the via gateway tag and the 3.2M · 47% badge stay inside the button', async ({ page }, testInfo) => {
    const LONG_MODEL = 'deepseek-v4p1-flash-thinking-preview-20261001';
    const fixture = await createCodexFixtureSession(page, 'MODEL_CHIP_LONG_NAME_READY');
    const owner = { ctmSessionId: fixture.sid, agentType: 'codex', providerSessionId: 'fixture-root', processGeneration: 1 };
    // One measurement pass over the five boxes that matter (chip, row, label, tag, badge), plus the
    // row's children classified by ROLE — a class-name string compare would break on an unrelated
    // utility class (ctx-warn) that says nothing about which box holds the model name.
    const measureChip = (id) => page.locator(`.model-switch-chip[data-session-id="${id}"]`).evaluate((el) => {
      const box = (node) => {
        if (!node) return null;
        const r = node.getBoundingClientRect();
        return { left: r.left, right: r.right, width: r.width, scrollWidth: node.scrollWidth, clientWidth: node.clientWidth, text: node.textContent };
      };
      const roleOf = (node) => node.classList.contains('model-chip-label') ? 'label'
        : node.classList.contains('model-chip-tag') ? 'tag'
          : node.classList.contains('model-token-badge') ? 'badge'
            : 'other:' + node.className;
      const lead = el.querySelector('.model-chip-lead');
      return {
        viewportWidth: document.documentElement.clientWidth,
        chip: box(el),
        lead: box(lead),
        label: box(el.querySelector('.model-chip-label')),
        tag: box(el.querySelector('.model-chip-tag')),
        badge: box(el.querySelector('.model-token-badge')),
        leadChildren: lead ? [...lead.children].map((c) => c.className) : [],
        leadChildRoles: lead ? [...lead.children].map(roleOf) : [],
        counts: {
          label: el.querySelectorAll('.model-chip-label').length,
          tag: el.querySelectorAll('.model-chip-tag').length,
          badge: el.querySelectorAll('.model-token-badge').length,
        },
        ariaLabel: el.getAttribute('aria-label'),
      };
    });
    try {
      const chip = modelChip(page, fixture.sid);
      await seedTypedModelAuthority(page, fixture.sid, {
        owner,
        revision: 1,
        selection: ledgerFact(LONG_MODEL, 'concrete', 'codex:thread-settings'),
        resolved: ledgerFact(LONG_MODEL, 'concrete', 'codex:thread-settings'),
        lastCompletedTurn: ledgerFact(LONG_MODEL, 'concrete', 'codex:thread-settings'),
        meta: {
          model_id: LONG_MODEL, model_provider: 'deepseek', model_source: 'codex:thread-settings',
          lead_route: { route_id: 'p-ds', model: LONG_MODEL },
          tokens: { ctx: 3200000, total: 3200000, cumulativeTotal: 3200000, window: 6808510, ctxPct: 47, exact: true, label: '3.2M', costUsd: 3.5 },
        },
      });
      await expect(chip).toBeVisible();

      // The seed changes the model owner, which starts an asynchronous delegate read. Wait for the
      // settled chip paint before taking a one-shot geometry/accessibility snapshot; the temporary
      // "Reading the delegate model…" aria-label is not the session's final accessible name.
      await expect(chip).toHaveAttribute('aria-label', /^Lead: \S/);

      // The defect, measured: the context badge's box must sit inside the button's own visible box.
      const long = await measureChip(fixture.sid);
      expect(long.chip.width, 'the chip keeps its existing 260px cap').toBeLessThanOrEqual(260.5);
      expect(long.badge, 'the context badge is painted').not.toBeNull();
      expect(long.badge.text, 'the count and the percentage survive with their own formatting').toBe(' · 3.2M · 47%');
      expect(long.badge.right, 'the badge is never pushed past the chip’s right edge').toBeLessThanOrEqual(long.chip.right + 0.5);
      expect(long.badge.left, 'the badge is inside the chip').toBeGreaterThanOrEqual(long.chip.left);
      expect(long.badge.width, 'the badge box is not squeezed to nothing').toBeGreaterThan(0);
      expect(long.tag, 'the route tag is painted').not.toBeNull();
      expect(long.tag.right, 'the tag is never pushed past the chip’s right edge').toBeLessThanOrEqual(long.chip.right + 0.5);
      // The name is its own box — the tag and the badge are its siblings, never concatenated into it.
      expect(long.leadChildRoles, 'label, tag and badge are three separate sibling boxes, in that order').toEqual(['label', 'tag', 'badge']);
      expect(long.counts, 'the chip holds exactly one label, one tag and one badge').toEqual({ label: 1, tag: 1, badge: 1 });
      // …and the name really does overflow its box (otherwise this fixture proves nothing about clipping).
      expect(long.label.scrollWidth).toBeGreaterThan(long.label.clientWidth);
      expect(long.label.text).toMatch(/DeepSeek/);
      expect(long.label.text).not.toMatch(/via gateway|3\.2M/);
      // The FULL name is still the button's accessible name even though the box truncates it.
      // The label box is a rendering artifact, so every token it shows must be reachable through the
      // name — asserted per token, never as one substring that could degenerate into a vacuous
      // `toContain('')` — guarded first by non-vacuity facts (a multi-token name, and a version token).
      const labelTokens = long.label.text.replace(/^\S+\s+/, '').split(/\s+/).filter((t) => t.length >= 3);
      expect(labelTokens.length, 'the fixture really renders a multi-token model name').toBeGreaterThanOrEqual(3);
      expect(labelTokens.some((t) => /\d/.test(t)), 'the label really carries a version token').toBe(true);
      expect(long.ariaLabel, 'the accessible name is the lead summary, not the glyph alone').toMatch(/^Lead: \S/);
      for (const token of labelTokens) {
        expect(long.ariaLabel.toLowerCase(), `the accessible name carries the label token "${token}"`).toContain(token.toLowerCase());
      }
      // The family name is pinned by the fixture's id, so it survives whatever pretty-name formatting
      // the label itself used (the version is covered by the label's own version token above).
      expect(long.ariaLabel).toMatch(/deepseek/i);
      await testInfo.attach('session-model-chip-long-name.json', { body: JSON.stringify(long, null, 2), contentType: 'application/json' });
      await page.screenshot({ path: testInfo.outputPath('session-model-chip-long-name.png') });

      // A live token repaint rewrites the SAME row — one badge, one tag, one label, still contained.
      // The repaint stands in for a server token update, so the replayed row carries the new tokens too
      // (otherwise a later inventory frame would restore the seeded 3.2M).
      const liveTokens = { ctx: 4100000, total: 4100000, cumulativeTotal: 4100000, window: 6808510, ctxPct: 60, exact: true, label: '4.1M', costUsd: 4.2 };
      seededRows.set(fixture.sid, Object.assign({}, seededRows.get(fixture.sid), { tokens: liveTokens }));
      await page.evaluate(({ sessionId, tokens }) => {
        window._applySessionTokens(window._ctmState.sessions.get(sessionId), tokens);
      }, { sessionId: fixture.sid, tokens: liveTokens });
      await expect(chip.locator('.model-token-badge')).toHaveText(' · 4.1M · 60%');
      const repainted = await measureChip(fixture.sid);
      expect(repainted.leadChildRoles, 'a token repaint leaves exactly one label, tag and badge, in order').toEqual(['label', 'tag', 'badge']);
      expect(repainted.counts, 'a token repaint duplicates nothing').toEqual({ label: 1, tag: 1, badge: 1 });
      expect(repainted.badge.right).toBeLessThanOrEqual(repainted.chip.right + 0.5);
      expect(repainted.label.text).toBe(long.label.text);
      expect(await chip.locator('.model-chip-tag').count()).toBe(1);
      expect(await chip.locator('.model-token-badge').count()).toBe(1);

      // Narrow viewport: the same containment holds when the window is barely wider than the chip.
      await page.setViewportSize({ width: 760, height: 700 });
      const narrow = await measureChip(fixture.sid);
      expect(narrow.viewportWidth, 'the narrow viewport took effect').toBeLessThan(long.viewportWidth);
      // The chip is still laid out at the narrow width: a nonzero box, still under its own 260px cap.
      // Whether the chip sits inside the WINDOW is the session toolbar's business, not this chip's, so
      // no viewport-wide placement is asserted here.
      expect(narrow.chip.width, 'the chip is still laid out at the narrow width').toBeGreaterThan(0);
      expect(narrow.chip.right, 'the chip box has an inside and an outside').toBeGreaterThan(narrow.chip.left);
      expect(narrow.chip.width).toBeLessThanOrEqual(260.5);
      // …and the numbers stay inside the chip's OWN visible box, exactly as at the desktop width.
      expect(narrow.badge, 'the badge survives the narrow layout').not.toBeNull();
      expect(narrow.badge.text).toBe(' · 4.1M · 60%');
      expect(narrow.badge.width, 'the badge is not squeezed to nothing').toBeGreaterThan(0);
      expect(narrow.badge.left, 'the badge is inside the chip').toBeGreaterThanOrEqual(narrow.chip.left);
      expect(narrow.badge.right, 'a narrow window never clips the badge').toBeLessThanOrEqual(narrow.chip.right + 0.5);
      expect(narrow.tag.right, 'the route tag stays inside the chip too').toBeLessThanOrEqual(narrow.chip.right + 0.5);
      // The name is still the box that yields the width; a label that fits would prove nothing here.
      expect(narrow.label.scrollWidth, 'the name still overflows its box at the narrow width').toBeGreaterThan(narrow.label.clientWidth);
      expect(narrow.leadChildRoles).toEqual(['label', 'tag', 'badge']);
      await page.screenshot({ path: testInfo.outputPath('session-model-chip-narrow.png') });
      await page.setViewportSize({ width: 1440, height: 900 });

      // A short name with no route tag and no token data is unchanged — one label box, nothing else.
      await seedTypedModelAuthority(page, fixture.sid, {
        owner,
        revision: 2,
        selection: ledgerFact('claude-opus-5', 'concrete', 'codex:thread-settings'),
        resolved: ledgerFact('claude-opus-5', 'concrete', 'codex:thread-settings'),
        lastCompletedTurn: ledgerFact('claude-opus-5', 'concrete', 'codex:thread-settings'),
        meta: { model_id: 'claude-opus-5', model_provider: 'anthropic', lead_route: null, tokens: null },
      });
      const short = await measureChip(fixture.sid);
      expect(short.leadChildRoles, 'the short name is the row’s only box').toEqual(['label']);
      expect(short.counts, 'no tag and no badge are painted beside a short name').toEqual({ label: 1, tag: 0, badge: 0 });
      expect(short.label.text).toMatch(/Opus 5/);
      expect(short.label.scrollWidth).toBeLessThanOrEqual(short.label.clientWidth + 0.5);
      expect(short.tag).toBeNull();
      expect(short.badge).toBeNull();

      // The picker is still ONE keyboard-reachable button after all of the above.
      await chip.focus();
      await expect(chip).toBeFocused();
      await chip.press('Enter');
      await expect(page.locator('.ctm-model-picker')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(chip).toBeFocused();
    } finally {
      fixture.cleanup();
    }
  });

  // The warm-cache lifecycle reproduction. The session carries the server's typed model facts (revision 3, gpt-6.1-sol at
  // high effort) and both model reads are already warm; its surface is then REALLY disposed and rebuilt
  // lazily by a user tab click — the rebuilt chip mounts on the '(detecting…)' placeholder — and the
  // server's activity heartbeat follows. The label and the token badge must both be on screen, and nothing
  // in the whole cycle may POST a lead-model mutation.
  test('a warm-cache tab click repaints the lazily recreated model chip: label + token badge, zero lead-model POSTs', async ({ page }, testInfo) => {
    const fixture = await createCodexFixtureSession(page, 'MODEL_CHIP_WARM_ACTIVATION_READY');
    const other = await createCodexFixtureSession(page, 'MODEL_CHIP_WARM_ACTIVATION_OTHER');
    const sessionTab = (id) => page.locator(`#tabbar .tab[data-session-id="${id}"]`).first();
    const lead = (id) => modelChip(page, id).locator('.model-chip-lead');
    try {
      // 1. The typed model facts a `created` frame supplies, owner and CURRENT health
      //    included — the owner four-tuple is what makes the ledger paint at all.
      await seedTypedModelAuthority(page, fixture.sid, {
        owner: { ctmSessionId: fixture.sid, agentType: 'codex', providerSessionId: 'fixture-root', processGeneration: 1 },
        revision: 3,
        selection: ledgerFact('gpt-6.1-sol', 'concrete', 'codex:thread-settings', 1000, { effort: 'high' }),
        resolved: ledgerFact('gpt-6.1-sol', 'concrete', 'codex:thread-settings', 1000, { effort: 'high' }),
        lastCompletedTurn: ledgerFact('gpt-6.1-sol', 'concrete', 'codex:thread-settings', 2000, { effort: 'high' }),
        meta: {
          agentType: 'codex',
          model_id: 'gpt-6.1-sol',
          model_provider: 'openai',
          model_source: 'codex:thread-settings',
          model_selected: 'gpt-6.1-sol',
          model_observed_at: 2000,
          model_last_turn: 'gpt-6.1-sol',
          model_effort: 'high',
        },
      });

      // 2. Make the warm-cache precondition OBSERVABLE instead of assumed: a harmless queued request for the
      //    model this session already runs (it never moves the lead label — only `awaiting_turn` does that),
      //    then fence every earlier request read, then a real tab activation. Both reads must then be CONSUMED
      //    by the poll below before the surface is disposed, so no outstanding completion can rescue the later
      //    paint and hand a passing label to a chip that was never repainted.
      pickerRequestState.request = {
        id: 'warm-cache-fence', ctm_session_id: fixture.sid, agent: 'codex',
        model_id: 'gpt-6.1-sol', scope: 'session', state: 'queued', phase: 'queued',
        effort: 'high', cancellable: true, detail: '',
      };
      await page.evaluate(() => window.CtmSessionModelPicker.resetRequestCache());
      await sessionTab(other.sid).click();
      await sessionTab(fixture.sid).click();
      await expect.poll(
        () => page.evaluate((sessionId) => {
          const model = window.CtmSessionModelPicker.chipModel(sessionId);
          const label = model && model.delegate ? String(model.delegate.label || '') : '';
          return {
            requestState: model && model.request ? model.request.state : '',
            // The delegate-prefs stub resolves to its vendor model (`gpt-5.6-terra`); '…' (reading) and
            // '?' (failed) never match, so this is "the delegate response was consumed", not "some label".
            delegateResolved: /GPT-5\.6/i.test(label),
          };
        }, fixture.sid),
        { message: 'both model reads are consumed before the surface is disposed' },
      ).toEqual({ requestState: 'queued', delegateResolved: true });
      await expect(lead(fixture.sid)).toContainText(/GPT-6\.1.*SOL/i);

      // 3. REAL disposal plus the lazy stub a never-opened (or evicted) session has, so the next activation
      //    rebuilds the surface and its chip from scratch. The mounted chip is tagged first, so the assertion
      //    below can prove the element on screen afterwards is a NEW one (not this one left untouched).
      await page.evaluate((sessionId) => {
        const chipBefore = document.querySelector(`.model-switch-chip[data-session-id="${sessionId}"]`);
        if (chipBefore) chipBefore.dataset.preDisposal = 'stale';
        const s = window._ctmState.sessions.get(sessionId);
        const meta = s.meta;
        window._disposeSessionClientSurface(s);
        window._ctmState.sessions.delete(sessionId);
        window._createTerminalStub(sessionId);
        window._ctmState.sessions.get(sessionId).meta = meta;
      }, fixture.sid);
      await sessionTab(other.sid).click();

      // 4. The user clicks back: the surface is created cold, then repainted from the warm cache.
      await sessionTab(fixture.sid).click();
      const recreated = modelChip(page, fixture.sid);
      await expect(recreated).toBeVisible();
      await expect(recreated).not.toHaveAttribute('data-pre-disposal', 'stale');
      await expect(recreated.locator('.model-chip-lead')).toContainText(/GPT-6\.1.*SOL/i);
      await expect(recreated).not.toContainText('detecting');

      // 5. The server's activity heartbeat paints the token badge next to the label (never instead of it).
      await page.evaluate((sessionId) => {
        window.onSessionActivity({ sessions: [{ id: sessionId, tokens: {
          ctx: 420000, total: 420000, cumulativeTotal: 420000, window: 840000, ctxPct: 50, exact: true,
          costUsd: 3.5, label: '420k', contextLabel: '420k', source: 'server:heartbeat',
        } }] });
      }, fixture.sid);
      await expect(recreated.locator('.model-token-badge')).toHaveText('· 420k · 50%');
      await expect(recreated.locator('.model-chip-lead')).toContainText(/GPT-6\.1.*SOL/i);
      await expect(recreated).not.toContainText('detecting');

      // The whole cycle sent no inference request and mutated no selection.
      expect(pickerPosts).toHaveLength(0);
      // DOM snapshot evidence from the isolated fixture page (no private data).
      await testInfo.attach('warm-cache-recreated-chip.html', {
        body: await recreated.evaluate((el) => el.outerHTML), contentType: 'text/html',
      });
    } finally {
      other.cleanup();
      fixture.cleanup();
    }
  });

  // The page's real `created` entrypoint (`case 'created': onCreated(msg)`) must land the
  // frame's typed model facts on the session and reach the chip. onCreated itself only builds
  // model_id/model_provider; model_state/model_source/model_selected/model_observed_at/model_last_turn/
  // model_effort arrive through CtmSessionModelPicker.applyCreatedModelFields, so an unwired seam shows up as a
  // missing model_state (revision) rather than as a passing chip. (The WS envelope/dispatch plumbing is not
  // exercised — the render fixture's server never emits this frame.)
  test('a real created frame hydrates its typed model facts onto the session and paints them on the chip', async ({ page }, testInfo) => {
    const fixture = await createCodexFixtureSession(page, 'MODEL_CHIP_CREATED_FRAME_READY');
    try {
      // The session ROW is rebuilt wholesale from every later inventory frame (`existing.meta =
      // ownRowMeta(sess)`, index.html:24464), whose placeholder authority (owner null, health
      // owner_unavailable) paints "Model unavailable" — a load run measured the hydrated model_state GONE
      // one sample after onCreated. Replay these facts (revision 1, below the frame's 3) on every frame.
      const owner = { ctmSessionId: fixture.sid, agentType: 'codex', providerSessionId: 'fixture-root', processGeneration: 1 };
      const ledger = (ms) => ledgerFact('gpt-6.1-sol', 'concrete', 'codex:thread-settings', ms, { effort: 'high' });
      const typedFacts = { selection: ledger(1000), resolved: ledger(1000), lastCompletedTurn: ledger(2000) };
      seededRows.set(fixture.sid, Object.assign({}, seededRows.get(fixture.sid), {
        model_id: 'gpt-6.1-sol', model_provider: 'openai', model_source: 'codex:thread-settings', model_selected: 'gpt-6.1-sol',
        model_observed_at: 2000, model_last_turn: 'gpt-6.1-sol', model_effort: 'high', model_owner: owner,
        model_observation_health: { status: 'current', reason: null, owner, lastSuccessRevision: 1 },
        model_state: Object.assign({}, owner, { revision: 1 }, typedFacts),
      }));
      const applied = await page.evaluate(({ sessionId, owner: sessionOwner, typedFacts: facts }) => {
        const before = window._ctmState.sessions.get(sessionId);
        window.onCreated({
          type: 'created', id: sessionId, agentType: 'codex',
          label: before.meta.label || 'fixture session', title: before.meta.title || '',
          cwd: before.meta.cwd, pid: before.meta.pid, cmd: before.meta.cmd, args: before.meta.args,
          model_id: 'gpt-6.1-sol', model_provider: 'openai', model_source: 'codex:thread-settings',
          model_selected: 'gpt-6.1-sol', model_observed_at: 2000, model_last_turn: 'gpt-6.1-sol', model_effort: 'high',
          model_owner: sessionOwner,
          model_observation_health: { status: 'current', reason: null, owner: sessionOwner, lastSuccessRevision: 3 },
          model_state: Object.assign({}, sessionOwner, { revision: 3 }, facts),
        });
        const after = window._ctmState.sessions.get(sessionId);
        return {
          modelId: after.meta.model_id,
          provider: after.meta.model_provider,
          source: after.meta.model_source,
          selected: after.meta.model_selected,
          observedAt: after.meta.model_observed_at,
          lastTurn: after.meta.model_last_turn,
          effort: after.meta.model_effort,
          revision: after.meta.model_state && after.meta.model_state.revision,
        };
      }, { sessionId: fixture.sid, owner, typedFacts });
      expect(applied).toEqual({
        modelId: 'gpt-6.1-sol', provider: 'openai', source: 'codex:thread-settings',
        selected: 'gpt-6.1-sol', observedAt: 2000, lastTurn: 'gpt-6.1-sol', effort: 'high', revision: 3,
      });
      const chip = modelChip(page, fixture.sid);
      await expect(chip).toBeVisible();
      await expect(chip.locator('.model-chip-lead')).toContainText(/GPT-6\.1.*SOL/i);
      await expect(chip).not.toContainText('detecting');
      expect(pickerPosts).toHaveLength(0);
      // DOM snapshot evidence from the isolated fixture page (no private data).
      await testInfo.attach('created-frame-chip.html', {
        body: await chip.evaluate((el) => el.outerHTML), contentType: 'text/html',
      });
    } finally {
      fixture.cleanup();
    }
  });

  test('a restarted lead shows the selected model while the previous model remains visible', async ({ page }) => {
    const fixture = await createCodexFixtureSession(page, 'MODEL_CHIP_PENDING_READY');
    try {
      // The pending target is qualified by its OWN owner: a phase in TARGET_SIDE_PHASES reads
      // `request.target_owner`, and the target only paints while that four-tuple matches the session's
      // typed owner (coding-session-model-presentation.js presentTypedLeadModel).
      await seedTypedModelAuthority(page, fixture.sid, {
        owner: { ctmSessionId: fixture.sid, agentType: 'codex', providerSessionId: 'fixture-root', processGeneration: 1 },
        selection: { value: 'gpt-5.6-terra', selectionKind: 'concrete', source: 'codex:turn-context', observedAtMs: 1000, providerId: 'openai', effort: null, sourceRevision: null },
        resolved: { value: 'gpt-5.6-terra', selectionKind: 'concrete', source: 'codex:turn-context', observedAtMs: 1000, providerId: 'openai', effort: null, sourceRevision: null },
        meta: { model_id: 'gpt-5.6-terra', model_source: 'codex:turn-context', tokens: { total: 191000, ctx: 191000, exact: true } },
      });
      await page.evaluate((sessionId) => {
        window.CtmSessionModelPicker.handleRequestFrame({ request: {
          id: 'pending-sol', ctm_session_id: sessionId, agent: 'codex', model_id: 'gpt-5.6-sol',
          scope: 'session', state: 'awaiting_turn', intent_revision: 0, effort_only: false,
          target_owner: { ctmSessionId: sessionId, agentType: 'codex', providerSessionId: 'fixture-root', processGeneration: 1 },
        } });
      }, fixture.sid);
      const chip = modelChip(page, fixture.sid);
      await expect(chip.locator('.model-chip-lead')).toContainText(/GPT-5\.6.*SOL/i);
      // A session that carries a typed ledger ALWAYS has a native decoration view, so the
      // token badge is painted next to the pending label (coding-session-model-presentation.js
      // sessionModelChipView: `showTokens: !!view || !awaitingModelTurn`; the decoration view owns
      // the token decision). The badge never replaces the label — that is the invariant this case
      // guards: the pending target AND the context occupancy are both on screen.
      await expect(chip.locator('.model-token-badge')).toHaveCount(1);
      await expect(page.locator(`.model-request-note[data-session-id="${fixture.sid}"]`)).toContainText('confirms on next turn');
      await chip.click();
      const picker = page.locator('.ctm-model-picker');
      await expect(picker.getByRole('tab', { name: /Lead/ })).toContainText(/GPT-5\.6.*SOL.*verifying/i);
      await expect(picker.getByRole('option', { name: /GPT-5.6 Sol/ })).toHaveAttribute('aria-selected', 'true');
      await expect(picker.getByRole('option', { name: /GPT-5.6 Terra/ })).toContainText('Previous');
      // The pending pane states the SELECTED target and the pending contract (this is the typed
      // pane's own wording — `leadStatusPrefix(presentation, modelState)` at
      // session-model-picker.js:1373 plus the 'CTM request · verifying…' line at :1412).
      await expect(picker.locator('.memda-model-config')).toContainText(/Selected: GPT-5\.6.*SOL/i);
      await expect(picker.locator('.memda-model-config')).toContainText('CTM request · verifying on the next completed turn');
      // REPORTED PRODUCT GAP (see the case comment above the seeding): the legacy pane line
      // 'Previously recorded model: <raw meta.model_id>' is UNREACHABLE for a typed session —
      // session-model-picker.js:1389 guards it with `!modelState` and coding-session-model-presentation.js:768-772
      // guards the chip's twin with `view === null`. Both guards are deliberate (the typed contract demotes the
      // raw `meta.model_id`), so the previously-recorded model is instead carried by the typed
      // surfaces that do exist: the Terra row's own 'Previous' badge (asserted directly above) and
      // the pending-target headline. The typed projection never names the ledger's last completed
      // turn while a target is pending (`presentTypedLeadModel` requestQualified early-return,
      // coding-session-model-presentation.js:673-676), which is the minimal production change if the
      // pane is required to show it: carry `lastUsedValue: turn ? turn.value : null` on that branch.
    } finally {
      fixture.cleanup();
    }
  });

  test('desktop and phone render durable transition phases from the shared request presentation', async ({ page }) => {
    const fixture = await createCodexFixtureSession(page, 'MODEL_TRANSITION_PHASE_READY', { agentType: 'codex' });
    try {
      // This session's created frame carries a PRESENT-but-NULL owner, so a legacy-only
      // injection reads as "Model unavailable". Seed the typed contract instead (the same one a real
      // coding session ships): one owner four-tuple + its ledger, so the chip paints the ledger fact.
      const owner = { ctmSessionId: fixture.sid, agentType: 'codex', providerSessionId: 'fixture-root', processGeneration: 1 };
      await seedTypedModelAuthority(page, fixture.sid, {
        owner: { ...owner },
        revision: 1,
        selection: ledgerFact('gpt-5.6-terra', 'concrete', 'codex:turn-context'),
        resolved: ledgerFact('gpt-5.6-terra', 'concrete', 'codex:turn-context'),
        meta: { agentType: 'codex', model_id: 'gpt-5.6-terra', model_source: 'codex:turn-context' },
      });
      const desktopChip = modelChip(page, fixture.sid);
      // The pending target is qualified by its OWN owner (TARGET_SIDE_PHASES reads `request.target_owner`,
      // coding-session-model-presentation.js presentTypedLeadModel:661-664), so the durable request names
      // the four-tuple it is switching TO — the same one the session is running.
      const preparing = {
        id: 'transition-1', ctm_session_id: fixture.sid, agent: 'codex', model_id: 'gpt-5.6-sol',
        state: 'awaiting_turn', phase: 'preparing', cancellable: false, target_owner: { ...owner },
      };
      pickerRequestState.request = preparing;
      await page.evaluate((request) => window.CtmSessionModelPicker.handleRequestFrame({ request }), preparing);
      await expect(desktopChip.locator('.model-chip-lead')).toContainText(/GPT-5\.6.*TERRA/i);
      const desktopNote = page.locator(`.model-request-note[data-session-id="${fixture.sid}"]`);
      await expect(desktopNote).toContainText(/Preparing.*GPT-5\.6.*SOL/i);
      await expect(desktopNote.getByRole('button', { name: /cancel/i })).toBeHidden();

      const refused = { ...preparing, phase: 'failed', state: 'failed', reason: 'lead_source_changed', detail: 'Source provider changed before hand-off.' };
      pickerRequestState.request = refused;
      await page.evaluate((request) => window.CtmSessionModelPicker.handleRequestFrame({ request }), refused);
      await expect(desktopNote).toBeHidden();
      const refusalToast = page.locator('#toast-container .toast:not(.hide)')
        .filter({ hasText: /Could not switch the lead to.*Source provider changed before hand-off\./ });
      await expect(refusalToast).toHaveCount(1);
      await expect(refusalToast).toContainText(/Could not switch the lead to.*Source provider changed before hand-off\./);
      await expect(desktopChip.locator('.model-chip-lead')).not.toContainText(/GPT-5\.6.*SOL/i);

      // Reload asks the API again and renders the durable in-progress request.
      pickerRequestState.request = preparing;
      await page.reload();
      const reloadedChip = modelChip(page, fixture.sid);
      await expect(reloadedChip.locator('.model-chip-lead')).not.toContainText(/GPT-5\.6.*SOL/i);
      await expect(page.locator(`.model-request-note[data-session-id="${fixture.sid}"]`)).toContainText(/Preparing.*GPT-5\.6.*SOL/i);

      // The same request presentation drives the phone header and sheet control.
      // The phone has no `window._ctmState` and owns no client session store: its card IS the
      // `/api/sessions/standup` payload (public/m/app.js applyStandupSnapshot -> findSession), which the
      // render server publishes for this fixture as a native placeholder — present-but-NULL owner
      // (lib/coding-session-model-public.js decorateNativePlaceholderModelAuthority:349-356). The phone
      // therefore reads "Model unavailable" for the same reason the desktop did, and only a KNOWN owner
      // lets the shared presenter qualify the pending target (presentTypedLeadModel requestQualified).
      // A live session ships exactly this: one owner tuple, health naming it, and the matching ledger.
      await page.route(/\/api\/sessions\/standup(\?|$)/, async (route) => {
        try {
          const response = await route.fetch();
          const body = await response.json();
          for (const card of Array.isArray(body && body.sessions) ? body.sessions : []) {
            if (!card || (card.id !== fixture.sid && card.sessionId !== fixture.sid)) continue;
            card.model_owner = { ...owner };
            card.model_observation_health = { status: 'current', reason: null, owner: { ...owner }, lastSuccessRevision: 1 };
            card.model_state = {
              ...owner, revision: 1,
              selection: ledgerFact('gpt-5.6-terra', 'concrete', 'codex:turn-context'),
              resolved: ledgerFact('gpt-5.6-terra', 'concrete', 'codex:turn-context'),
              lastCompletedTurn: null,
            };
          }
          await route.fulfill({ response, json: body });
        } catch (err) {
          // expected: the snapshot could not be read back — serve the server's own answer untouched.
          await route.continue();
        }
      });
      await page.setViewportSize({ width: 393, height: 852 });
      await page.goto(new URL('/m/', page.url()).toString());
      const row = page.locator(`[data-open-session="${fixture.sid}"]`).first();
      await expect(row).toBeVisible();
      await row.click();
      const detailToggle = page.locator('#detail-meta-toggle');
      await expect(detailToggle).toBeVisible();
      await expect(detailToggle).toHaveAttribute('aria-label', /Session details: model and actions, collapsed/i);
      await detailToggle.click();
      await expect(detailToggle).toHaveAttribute('aria-expanded', 'true');
      const phoneControl = page.locator('#detail-model-control');
      await expect(phoneControl).toBeVisible();
      const phoneChip = phoneControl.locator('.model-switch-chip');
      await expect(phoneChip.locator('.model-chip-lead')).not.toContainText(/GPT-5\.6.*SOL/i);
      const phoneNote = phoneControl.locator('.model-request-note');
      await expect(phoneNote).toContainText(/Preparing.*GPT-5\.6.*SOL/i);
      await phoneChip.click();
      await expect(page.locator('#model-picker-sheet')).toBeVisible();
      await expect(page.locator('#model-picker-detail')).toContainText(/Transition: Preparing.*GPT-5\.6.*SOL/i);
      await page.locator('#model-picker-close').click();

      // After launch the target is visibly pending, and the backend's cancellation permission controls the real button.
      const awaiting = { ...preparing, state: 'awaiting_turn', phase: 'awaiting_turn', cancellable: true };
      pickerRequestState.request = awaiting;
      await page.evaluate((request) => window.CtmSessionModelPicker.handleRequestFrame({ request }), awaiting);
      await expect(phoneChip.locator('.model-chip-lead')).toContainText(/GPT-5\.6.*SOL.*verifying/i);
      const cancel = phoneNote.getByRole('button', { name: /cancel/i });
      await expect(cancel).toBeVisible();
      await cancel.click();
      await expect(phoneNote).toBeHidden();
      expect(pickerRequestState.request.phase).toBe('cancelled');
    } finally {
      fixture.cleanup();
    }
  });

  // The lead segment opens the shared picker with both tabs; the keyboard applies a request; the chip only DECORATES it.
  test('lead segment opens the picker with Lead and Delegate tabs, ArrowDown+Enter POSTs the request, Esc returns focus to the chip', async ({ page }) => {
    const fixture = await createCodexFixtureSession(page, 'MODEL_CHIP_PICKER_READY');
    try {
      const posts = pickerPosts;
      // The Lead Apply is conditional on THIS view's own still-current reviewed snapshot, and a
      // snapshot exists only while the session's typed owner descriptor AGREES field by field with the
      // owner the options envelope published (private-model-lifetime.js actionSnapshot ->
      // actionOwnerAgrees:670-676). The fixture's created frame carries a present-but-NULL owner, so its
      // descriptor is `{kind:'unknown'}` and Apply could never fire. Seed the typed contract the stub
      // answers for (`expected_owner`, stubPickerRoutes).
      await seedTypedModelAuthority(page, fixture.sid, {
        owner: { ctmSessionId: fixture.sid, agentType: 'codex', providerSessionId: 'desktop-picker-thread', processGeneration: 0 },
        revision: 0,
        selection: ledgerFact('gpt-5.6-terra', 'concrete', 'codex:turn-context'),
        resolved: ledgerFact('gpt-5.6-terra', 'concrete', 'codex:turn-context'),
        meta: { model_id: 'gpt-5.6-terra', model_observed_at: Date.now() },
      });
      const chip = modelChip(page, fixture.sid);
      const picker = page.locator('.ctm-model-picker');
      await chip.click();
      await expect(picker).toBeVisible();
      const tabs = picker.getByRole('tab');
      await expect(tabs).toHaveCount(2);
      await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true');
      await expect(tabs.nth(0)).toContainText('Lead');
      await expect(tabs.nth(1)).toContainText('Delegate');
      // The Lead footer counts what the tab drew — two native rows, no gateway routes.
      await expect(picker.locator('.memda-model-source-note')).toContainText('2 native · 0 via gateway');
      await expect(picker.getByRole('option')).toHaveCount(2);
      await expect(picker.locator('.memda-model-apply')).toHaveText('Use for this session');
      await expect(picker.getByRole('combobox')).toBeFocused();

      // Esc: back to the chip, never to the terminal.
      await page.keyboard.press('Escape');
      await expect(picker).toHaveCount(0);
      await expect(chip).toBeFocused();

      // Keyboard apply: ArrowDown selects GPT-5.6 Sol, Enter POSTs it.
      await chip.press('Enter');
      await expect(picker).toBeVisible();
      await expect(picker.getByRole('option')).toHaveCount(2);
      // A retained list can be replaced by Loading; wait for this view's fresh Sol option before typing.
      await expect(picker.getByRole('option').filter({ hasText: 'GPT-5.6 Sol' })
        .filter({ hasNot: page.locator('[title="Refresh to verify these model options"]') })).toBeVisible();
      await expect(picker.getByRole('combobox')).toBeFocused();
      await page.keyboard.press('ArrowDown');
      await expect(picker.locator('.memda-model-apply')).toBeEnabled();
      await page.keyboard.press('Enter');
      await expect(picker).toHaveCount(0);
      expect(posts).toHaveLength(1);
      expect(posts[0].model_id).toBe('gpt-5.6-sol');
      expect(posts[0].scope).toBe('session');
      expect(String(posts[0].client_request_id)).toMatch(/^lm-/);

      // The chip decorates the queued request but its own label stays the CLI-reported model.
      const note = page.locator(`.model-request-note[data-session-id="${fixture.sid}"]`);
      await expect(note).toBeVisible();
      await expect(note).toHaveText(/^next: .+ \(when idle\)\s*\u2715$/);
      await expect(chip.locator('.model-chip-lead')).not.toContainText('Sol');
      await expect(chip).toBeFocused();
    } finally {
      fixture.cleanup();
    }
  });

  // A real Memda `/api/models/coding-catalog` item is IDENTITY-grouped — the top-level `model_id` is the
  // identity id, there is NO top-level `provider_id`, and the wire model id plus every route it runs on
  // live in `routes[]`. The item served below is the committed fixture
  // `packages/shared/test-fixtures/coding-catalog-routed-item.json` (read only). A routed Lead row's effort
  // choices are the ROUTE's own `reasoning_levels` — never an agent-specific literal, and never the
  // item's top-level reasoning_control (session-model-picker.js leadEffortsFor).
  test('routed Lead rows: the gateway route supplies the effort levels, and a route with none offers no effort control', async ({ page }) => {
    const fixture = await createCodexFixtureSession(page, 'MODEL_CHIP_ROUTED_CATALOG_READY');
    try {
      const item = JSON.parse(fs.readFileSync(
        path.join(__dirname, '../../../../shared/test-fixtures/coding-catalog-routed-item.json'), 'utf8'));
      // Each of the fixture's two route providers gets a catalog provider row the picker's routed-group
      // builder can call servable for a Codex lead (session-model-picker.js servableAgents reads
      // `upstream_apis`; 'openai-chat' serves both agents). `routable !== false` is required by
      // routeServable, `has_key` mirrors a configured gateway connection.
      const routeProvider = (id) => ({ id, name: 'Modal', routable: true, has_key: true, upstream_apis: ['openai-chat'] });
      const providers = [routeProvider('portkey-int-example-dev-modal'), routeProvider('portkey-int-example-team-modal')];
      const catalogBody = (models) => ({ models, providers, next_page_token: '', total_size: models.length, source: 'catalog' });
      // The SAME item, with every route's own level list emptied. The picker's catalog read is ONE walk
      // per owner generation, shared across views (private-model-lifetime.js read(): a warm entry for
      // this generation+revision is served without a refetch, so a re-open alone would replay the first
      // answer). The second variant is therefore reached through the picker's own invalidation seam —
      // `invalidateCatalog()` is exactly what the 'models'/'providers' data-changed broadcast and an
      // explicit Refresh call (session-model-picker.js invalidateCatalog -> lifetime bump).
      const itemWithoutLevels = () => ({
        ...item,
        routes: item.routes.map((route) => ({ ...route, reasoning_levels: [] })),
      });
      // Registered in the test BODY, so it wins over stubPickerRoutes' own answer (a later page.route
      // registration takes precedence in Playwright).
      let servedCatalog = catalogBody([item]);
      await page.route(/\/api\/models\/coding-catalog/, (route) => route.fulfill({
        status: 200, contentType: 'application/json', body: JSON.stringify(servedCatalog),
      }));

      const chip = modelChip(page, fixture.sid);
      const picker = page.locator('.ctm-model-picker');
      const detail = picker.locator('.ctm-session-picker-detail');
      // The routed row is labelled with the item's identity display name. One row per ITEM (the item's
      // preferred servable route is the one the row PUTs), so the fixture's two routes make one row.
      const routedRow = picker.getByRole('option').filter({ hasText: 'DeepSeek v4.1 Flash' });

      await chip.click();
      await expect(picker).toBeVisible();
      await expect(routedRow).toHaveCount(1);
      // The Lead footer counts what this tab drew — the two native Codex rows and the one gateway row.
      await expect(picker.locator('.memda-model-source-note')).toContainText('2 native · 1 via gateway');

      // Select by the row's label: the Lead route chip is actionable (it opens the route pane), so a
      // click on the row's centre can land on that chip instead of selecting the row.
      await routedRow.locator('.memda-model-row-main').click();
      await expect(detail.locator('.memda-model-config-eyebrow')).toHaveText('LEAD · via gateway');
      // The route's own levels, in the route's own order, after the always-present Default button.
      const choices = detail.locator('.memda-model-effort-choice');
      await expect(choices).toHaveCount(4);
      expect(await choices.evaluateAll((els) => els.map((el) => ({ value: el.dataset.effort, label: el.textContent }))))
        .toEqual([
          { value: '', label: 'Default' },
          { value: 'low', label: 'Low' },
          { value: 'medium', label: 'Medium' },
          { value: 'xhigh', label: 'Extra high' },
        ]);
      // The Codex note names the catalog's own window and the route's levels.
      await expect(detail).toContainText('CTM gives Codex this model’s settings: a 1,048,576-token context and low/medium/xhigh effort.');

      // The same item with `routes[*].reasoning_levels: []`: no effort buttons at all, and the note says so.
      servedCatalog = catalogBody([itemWithoutLevels()]);
      await page.keyboard.press('Escape');
      await expect(picker).toHaveCount(0);
      await page.evaluate(() => window.CtmSessionModelPicker.invalidateCatalog());
      await chip.click();
      await expect(picker).toBeVisible();
      await expect(routedRow).toHaveCount(1);
      await routedRow.locator('.memda-model-row-main').click();
      await expect(detail.locator('.memda-model-config-eyebrow')).toHaveText('LEAD · via gateway');
      await expect(detail.locator('.memda-model-effort-choice')).toHaveCount(0);
      await expect(detail.locator('.memda-model-effort-fixed')).toHaveText('Uses the model’s default');
      await expect(detail).toContainText('CTM gives Codex this model’s settings: a 1,048,576-token context and no adjustable effort.');
      // A rendering pin only: nothing was switched and nothing was POSTed.
      expect(pickerPosts).toHaveLength(0);
    } finally {
      fixture.cleanup();
    }
  });

  // The ONLY test that can see a count swallowed by the label's ellipsis. Every other picker assertion reads textContent,
  // which is identical whether the count is a separate box or concatenated into the ellipsized label;
  // this one measures boxes in a real browser. The `▾ N` count rides in its own non-shrinking box that
  // survives the 180px cap while only the label ellipsizes — so the count is inside the chip's visible
  // box even when the label is truncated. The older shape (count concatenated into the label) is
  // clipped away by the cap and fails the suffix-geometry assertions below.
  test('route chip layout: a long Portkey label ellipsizes and the ▾ N count stays inside the chip box', async ({ page }) => {
    const fixture = await createCodexFixtureSession(page, 'MODEL_CHIP_ROUTE_COUNT_READY');
    try {
      const base = JSON.parse(fs.readFileSync(
        path.join(__dirname, '../../../../shared/test-fixtures/coding-catalog-routed-item.json'), 'utf8'));
      // One routed item on three Portkey routes. The FIRST (preferred) route's provider id is long
      // enough that `Portkey · int-example-tenant-dev-…` overflows the chip's own 180px cap, so the
      // label really is truncated — a label that fits would pass the geometry assertions trivially.
      const routeProviderIds = [
        'portkey-int-example-tenant-dev-modal',
        'portkey-int-example-team-modal',
        'portkey-int-example-dev-modal',
      ];
      const item = {
        ...base,
        route_count: routeProviderIds.length,
        routes: routeProviderIds.map((provider_id) => ({
          model_id: 'deepseek-v4p1-flash',
          display_name: 'deepseek-v4p1-flash',
          provider_id,
          provider_name: 'modal',
          connection_kind: 'portkey',
          source: 'portkey',
          has_key: true,
        })),
      };
      const catalog = {
        models: [item],
        // Every route's provider must exist, be routable and serve a Codex lead (session-model-picker.js
        // servableAgents reads `upstream_apis`; 'openai-chat' serves both agents) — otherwise the row
        // would be hidden-counted instead of drawn, and this lookup would find no chip at all.
        providers: routeProviderIds.map((id) => ({ id, name: 'Modal', routable: true, has_key: true, upstream_apis: ['openai-chat'] })),
        next_page_token: '',
        total_size: 1,
        source: 'catalog',
      };
      // Registered in the test BODY, so it wins over stubPickerRoutes' own empty-catalog answer.
      await page.route(/\/api\/models\/coding-catalog/, (route) => route.fulfill({
        status: 200, contentType: 'application/json', body: JSON.stringify(catalog),
      }));

      const picker = page.locator('.ctm-model-picker');
      await modelChip(page, fixture.sid).click();
      await expect(picker).toBeVisible();
      const routedRow = picker.getByRole('option').filter({ hasText: 'DeepSeek v4.1 Flash' });
      await expect(routedRow).toHaveCount(1);
      const chip = routedRow.locator('button.memda-model-tag.route.has-suffix');
      await expect(chip).toHaveCount(1);

      const measured = await chip.evaluate((el) => {
        const label = el.querySelector('.memda-model-tag-label');
        const suffix = el.querySelector('.memda-model-tag-suffix');
        const chipRect = el.getBoundingClientRect();
        const suffixRect = suffix.getBoundingClientRect();
        return {
          className: el.className,
          labelScrollWidth: label.scrollWidth, labelClientWidth: label.clientWidth,
          suffixScrollWidth: suffix.scrollWidth, suffixClientWidth: suffix.clientWidth,
          suffixText: suffix.textContent,
          chipLeft: chipRect.left, chipRight: chipRect.right,
          suffixLeft: suffixRect.left, suffixRight: suffixRect.right,
        };
      });
      expect(measured.className).toContain('has-suffix');
      // The label IS truncated: proves the fixture is long enough for the cap to bite.
      expect(measured.labelScrollWidth).toBeGreaterThan(measured.labelClientWidth);
      // The count is NOT truncated, and its own box reads the whole count.
      expect(measured.suffixScrollWidth).toBeLessThanOrEqual(measured.suffixClientWidth);
      expect(measured.suffixText).toBe('▾ 3');
      // …and its box sits inside the chip's visible box (the count is never cut off by the cap).
      expect(measured.suffixRight).toBeLessThanOrEqual(measured.chipRight + 0.5);
      expect(measured.suffixLeft).toBeGreaterThanOrEqual(measured.chipLeft);
    } finally {
      fixture.cleanup();
    }
  });

  test('the Delegate role option opens the Delegate rows with the native group and the Clear session pick action', async ({ page }) => {
    const fixture = await createCodexFixtureSession(page, 'MODEL_CHIP_DELEGATE_READY');
    try {
      const chip = modelChip(page, fixture.sid);
      await expect(chip).toHaveAttribute('title', /Delegate: GPT-5\.6/);
      await expect(chip).toHaveAttribute('title', /Delegate: .+ \(vendor default\)\. Click to change\./);
      await chip.click();
      const picker = page.locator('.ctm-model-picker');
      await expect(picker).toBeVisible();
      await expect(picker.locator('.ctm-model-picker-tabs-heading')).toHaveText('Which model do you want to set?');
      await expect(picker.getByRole('tab', { selected: true })).toContainText('Lead');
      await picker.getByRole('tab').filter({ hasText: 'Delegate' }).click();
      await expect(picker.getByRole('tab', { selected: true })).toContainText('Delegate');
      await expect(picker.getByRole('group').first()).toHaveAccessibleName(/Native subagent/);
      await expect(picker.getByRole('option').first()).toContainText('Same as lead');
      await expect(picker.locator('[data-action-id="reset"]')).toBeVisible();
      await expect(picker.locator('.memda-model-config')).toContainText('vendor default');
      await page.keyboard.press('Escape');
      await expect(chip).toBeFocused();
    } finally {
      fixture.cleanup();
    }
  });

  // The Delegate pane states the native transport restriction AND its /delegate remedy, keeps the saved
  // selection separate from what the process was configured with, and a native save is described as
  // a selection with a pending action — never as execution at the next native call.
  test('delegate tab: a Codex native restriction names the /delegate remedy, and a routed pick is the saved selection', async ({ page }, testInfo) => {
    const fixture = await createCodexFixtureSession(page, 'MODEL_CHIP_DELEGATE_NATIVE_READY');
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(String((error && error.message) || error)));
    try {
      const puts = [];
      const routedPrefs = {
        effective: { lane: 'routed', model: 'glm-5-3', route_id: 'portkey-team-modal', identity_id: 'zai/glm-5.3', display: 'GLM 5.3', source: 'session', effort: 'high' },
        ladder: [
          { rung: 'session', value: { lane: 'routed', model: 'glm-5-3', route_id: 'portkey-team-modal', display: 'GLM 5.3' } },
          { rung: 'default', value: null },
          { rung: 'vendor', value: null },
        ],
      };
      let saved = routedPrefs;
      await page.route(/\/api\/models\/delegate-prefs/, async (route) => {
        if (route.request().method() === 'PUT') {
          const body = JSON.parse(route.request().postData() || '{}');
          puts.push(body);
          saved = { effective: { ...body, source: 'session' }, ladder: [{ rung: 'session', value: { ...body } }, { rung: 'default', value: null }, { rung: 'vendor', value: null }] };
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ row: body }) });
        }
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(saved) });
      });
      await page.route(/\/api\/models\/coding-catalog/, (route) => route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({
          models: [{
            catalog_id: 'zai|glm-5-3', model_id: 'glm-5-3', display_name: 'GLM 5.3', provider_name: 'Z.ai',
            identity_id: 'zai/glm-5.3', route_count: 1, coding_capable: true,
            routes: [{ provider_id: 'portkey-team-modal', model_id: 'glm-5-3', connection_kind: 'portkey', has_key: true }],
          }],
          providers: [{ id: 'portkey-team-modal', routable: true, upstream_apis: ['openai-chat'] }],
          next_page_token: '', total_size: 1, source: 'catalog',
        }),
      }));
      // The launch pick is SERVER-owned — the pane reads it off the session row the server sent
      // (session-model-picker.js:193-195: `session.subagent_pick || session.meta.subagent_pick`).
      // A ONE-SHOT client-side write of `session.meta.subagent_pick` is not durable: public/index.html's
      // onSessionsList replaces that whole object from every `sessions` / `wake-manifest` row it
      // receives (`existing.meta = { ...sess }`, :24449), so a late row for THIS session silently
      // restores the server's own projection — this fixture launches a plain script with no Memda
      // answer, so that projection is `{kind:'none', reason:'read_failed'}` and the Delegate pane
      // falls back to "…Memda didn't answer at launch". That was the nightly failure: the first
      // open honoured the injection, a later payload overwrote it.
      //
      // So keep the pick ON the session the picker reads and merge it into every meta write for this
      // session. That is the same durability the server-owned field has, and it needs no product
      // change. The re-supply below is the falsifier: it performs the product's own write
      // (`existing.meta = { ...sess }`, :24449) carrying the server's read_failed projection, so the
      // test goes red again if the pin is ever removed.
      const SUBAGENT_PICK = { kind: 'unservable', reason: 'codex_lead_not_on_proxy', source: 'session', origin: 'memda' };
      await page.evaluate(({ sessionId, pick }) => {
        const session = window._ctmState.sessions.get(sessionId);
        let meta = Object.assign({}, session.meta, { subagent_pick: pick });
        Object.defineProperty(session, 'meta', {
          configurable: true,
          enumerable: true,
          get() { return meta; },
          set(next) { meta = Object.assign({}, next && typeof next === 'object' ? next : {}, { subagent_pick: pick }); },
        });
        window.populateModelSwitcher(sessionId);
      }, { sessionId: fixture.sid, pick: SUBAGENT_PICK });
      await page.evaluate((sessionId) => {
        const session = window._ctmState.sessions.get(sessionId);
        session.meta = Object.assign({}, session.meta, { subagent_pick: { kind: 'none', reason: 'read_failed' } });
      }, fixture.sid);
      expect(await page.evaluate((sessionId) => {
        const session = window._ctmState.sessions.get(sessionId);
        return session.subagent_pick || session.meta.subagent_pick || null;
      }, fixture.sid)).toEqual(SUBAGENT_PICK);

      // A save is a PROTOCOL, not a single roundtrip: PUT persists the pref, then the picker re-reads the
      // saved pref (GET ?ctm_session_id=…&agent=…) before closing the dialog; the toast may appear earlier.
      // Waiting on that refresh response keeps the transport/security roundtrips OUTSIDE the renderer
      // assertion below — the counts and toasts are still asserted unchanged, so a picker that never closes
      // (or a toast that never paints) still fails. The predicate matches the SAVED answer only: this
      // fixture's initial 'high' effort and the vendor-default read can never satisfy it.
      const waitForSavedDelegatePref = (lane, model) => page.waitForResponse(async (response) => {
        if (response.request().method() !== 'GET') return false;
        const url = new URL(response.url());
        if (url.pathname !== '/api/models/delegate-prefs') return false;
        if (url.searchParams.get('ctm_session_id') !== fixture.sid) return false;
        if (response.status() !== 200) return false;
        const body = await response.json();
        const effective = body && body.effective;
        return !!effective && effective.lane === lane && effective.model === model
          && effective.source === 'session' && effective.effort === '';
      });

      const chip = modelChip(page, fixture.sid);
      await chip.click();
      const picker = page.locator('.ctm-model-picker');
      await expect(picker).toBeVisible();
      await picker.getByRole('tab').filter({ hasText: 'Delegate' }).click();
      // Keyboard selection: the search combobox owns the arrow keys, and the highlighted row's pane
      // is what the user reads.
      await expect(picker.getByRole('option').filter({ hasText: 'GLM 5.3' })).toHaveCount(1);
      const combo = picker.getByRole('combobox');
      await combo.fill('glm');
      await page.keyboard.press('ArrowDown');
      const detail = picker.locator('.memda-model-config');
      await expect(detail).toContainText('Selected: GLM 5.3 · high (session pick)');
      await expect(detail).toContainText('Native subagents: CLI default — this transport can’t redirect native subagents — use /delegate for an external worker; no lead account or model change is required');
      await expect(detail).toContainText('External workers: GLM 5.3 · high · next /delegate');
      await expect(detail).toContainText('Takes effect at the next /delegate.');
      // Evidence is captured while the dialog is OPEN, so the shot shows the pane the assertions read.
      await page.screenshot({ path: testInfo.outputPath('delegate-routed-selection.png') });
      fs.writeFileSync(testInfo.outputPath('delegate-routed-selection.html'), await picker.evaluate((el) => el.outerHTML));
      await Promise.all([waitForSavedDelegatePref('routed', 'glm-5-3'), page.keyboard.press('Enter')]);
      await expect(picker).toHaveCount(0);
      await expect(page.locator('#toast-container .toast:not(.hide)')
        .filter({ hasText: 'Delegate for this session: GLM 5.3. Takes effect at the next /delegate; running workers keep their model.' })).toHaveCount(1);
      expect(puts.map((p) => [p.lane, p.model, p.route_id])).toEqual([['routed', 'glm-5-3', 'portkey-team-modal']]);
      // This routed row advertises no effort levels for a Codex lead, so the picker saves effort '':
      // from here the SAVED pref really is "effort not set" (the fixture's initial 'high' is gone).
      expect(puts[0].effort).toBe('');

      // Highlighting a NATIVE row does not change the saved pick: the pane still reports the SAVED
      // routed selection — at the effort that was actually saved — and shows the native candidate only
      // as the draft preview under After apply. Nothing is pending before the save.
      await chip.click();
      await expect(picker).toBeVisible();
      await picker.getByRole('tab').filter({ hasText: 'Delegate' }).click();
      const nativeRow = picker.getByRole('option').filter({ hasText: 'GPT-5.6 Terra' }).first();
      await nativeRow.click();
      await expect(detail).toContainText('Selected: GLM 5.3 (session pick)');
      await expect(detail).toContainText('External workers: GLM 5.3 · effort not set · next /delegate');
      await expect(detail).toContainText('After apply: GPT-5.6 Terra (session pick)');
      await expect(detail).not.toContainText('Relaunch this session to update native defaults.');
      await Promise.all([
        waitForSavedDelegatePref('native', 'gpt-5.6-terra'),
        picker.locator('.memda-model-apply').click(),
      ]);
      await expect(picker).toHaveCount(0);
      await expect(page.locator('#toast-container .toast:not(.hide)')
        .filter({ hasText: 'Delegate for this session: GPT-5.6 Terra. Saved as the native /delegate selection. Relaunch this session to update native defaults. Running workers keep their model.' }))
        .toHaveCount(1);

      // Only AFTER the save does the native selection exist, with its own pending action line.
      await chip.click();
      await expect(picker).toBeVisible();
      await picker.getByRole('tab').filter({ hasText: 'Delegate' }).click();
      await picker.getByRole('option').filter({ hasText: 'GPT-5.6 Terra' }).first().click();
      await expect(detail).toContainText('Selected: GPT-5.6 Terra (session pick)');
      await expect(picker.locator('.memda-model-effort-note').filter({ hasText: 'Delegate selection: native' }))
        .toHaveText('Delegate selection: native GPT-5.6 Terra · effort not set');
      await expect(detail).toContainText('Native subagents: CLI default — this transport can’t redirect native subagents');
      await expect(detail).toContainText('· applies on next launch');
      await expect(detail).toContainText('Relaunch this session to update native defaults.');
      await expect(detail).toContainText('Saved as the native /delegate selection.');
      await expect(detail).not.toContainText('next /delegate');
      const pendingLine = picker.locator('.memda-model-effort-note').filter({ hasText: 'Relaunch this session to update native defaults.' });
      await pendingLine.scrollIntoViewIfNeeded();
      await expect(pendingLine).toBeVisible();
      // Evidence: the pending line really is in view after scrolling, and the page has no
      // horizontal overflow.
      const geometry = await pendingLine.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return { top: rect.top, bottom: rect.bottom, height: rect.height, viewportHeight: window.innerHeight, scrollWidth: document.documentElement.scrollWidth, viewportWidth: window.innerWidth };
      });
      expect(geometry.height).toBeGreaterThan(8);
      expect(geometry.top).toBeGreaterThanOrEqual(-1);
      expect(geometry.bottom).toBeLessThanOrEqual(geometry.viewportHeight + 1);
      expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.viewportWidth + 1);
      await page.screenshot({ path: testInfo.outputPath('delegate-native-pending.png') });
      fs.writeFileSync(testInfo.outputPath('delegate-native-pending.html'), await picker.evaluate((el) => el.outerHTML));
      expect(pageErrors).toEqual([]);
    } finally {
      fixture.cleanup();
    }
  });

  test('opens the exact Codex session usage page from the adjacent model-chip arrow', async ({ page }) => {
    const fixture = await createCodexFixtureSession(page, 'MODEL_CHIP_USAGE_ARROW_READY');
    try {
      const chip = modelChip(page, fixture.sid);
      const arrow = modelUsageArrow(page, fixture.sid);
      await expect(chip).toBeVisible();
      await expect(chip).toHaveAttribute('aria-haspopup', 'dialog');
      await expect(arrow).toBeVisible();
      const box = await arrow.boundingBox();
      expect(box && box.width).toBeGreaterThanOrEqual(24);
      expect(box && box.height).toBeGreaterThanOrEqual(24);
      await expect(arrow).toHaveCSS('text-decoration-line', 'none');
      await arrow.focus();
      await expect(arrow).toBeFocused();

      const wasHoisted = await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        const arrow = document.querySelector(`.model-usage-arrow[data-session-id="${sessionId}"]`);
        const wasHoisted = !!document.getElementById('tabbar-session-controls').contains(arrow);
        s.agentType = 'shell';
        s.meta.agentType = 'shell';
        window.syncSessionModelControl(sessionId);
        return wasHoisted;
      }, fixture.sid);
      expect(wasHoisted).toBe(true);
      await expect(arrow).toHaveCount(0);
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.agentType = 'codex';
        s.meta.agentType = 'codex';
        window.syncSessionModelControl(sessionId);
        window.populateModelSwitcher(sessionId);
      }, fixture.sid);
      await expect(arrow).toBeVisible();

      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta.cwd = '';
        window.populateModelSwitcher(sessionId);
      }, fixture.sid);
      await expect(arrow).toBeVisible();

      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta.model_id = 'gpt-5';
        s.meta.tokens = { ctx: 1200, cumulativeTotal: 2400, ctxPct: 12 };
        window.populateModelSwitcher(sessionId);
        window._applySessionTokens(s, s.meta.tokens);
      }, fixture.sid);
      await expect(arrow).toHaveCount(1);

      const mousePopup = page.waitForEvent('popup');
      await arrow.click();
      const mouseUsagePage = await mousePopup;
      await mouseUsagePage.waitForLoadState();
      await expect(arrow).toHaveAttribute('aria-label', 'Open session usage');
      await expect(arrow).toHaveAttribute('title', 'Open session usage');
      await expect(arrow).toHaveAttribute('target', '_blank');
      await expect(arrow).toHaveAttribute('rel', 'noopener');
      await expect(arrow).toHaveAttribute('href', `/usage.html?session_id=${encodeURIComponent(fixture.sid)}`);
      await expect(mouseUsagePage).toHaveURL(new RegExp(`/usage\\.html\\?session_id=${encodeURIComponent(fixture.sid)}$`));
      await expect(mouseUsagePage).toHaveTitle(/ usage · CTM$/);
      await expect(mouseUsagePage.getByRole('heading', { name: 'Session usage' })).toBeVisible();
      await expect(mouseUsagePage.locator('#session')).toHaveValue(fixture.sid);
      const selectedSessionName = await mouseUsagePage.locator('#session option:checked').textContent();
      await expect(mouseUsagePage.locator('#session-name')).toHaveText(selectedSessionName || '');
      await expect.poll(() => page.evaluate(() => window._ctmState.activeTab)).not.toBe('codereview');
      await expect.poll(() => page.evaluate(() => window._ctmState.activeTab)).toBe(fixture.sid);
      await mouseUsagePage.close();

      await expect(arrow).toBeVisible();
      await arrow.focus();
      const keyboardPopup = page.waitForEvent('popup');
      await page.keyboard.press('Enter');
      const keyboardUsagePage = await keyboardPopup;
      await keyboardUsagePage.waitForLoadState();
      await expect(keyboardUsagePage).toHaveURL(new RegExp(`/usage\\.html\\?session_id=${encodeURIComponent(fixture.sid)}$`));
      await expect(keyboardUsagePage.locator('#session')).toHaveValue(fixture.sid);
      await expect.poll(() => page.evaluate(() => window._ctmState.activeTab)).toBe(fixture.sid);
      await keyboardUsagePage.close();

      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta.tokens = { ctx: 2400, cumulativeTotal: 3600, ctxPct: 24 };
        window.populateModelSwitcher(sessionId);
        window._applySessionTokens(s, s.meta.tokens);
      }, fixture.sid);
      await expect(modelUsageArrow(page, fixture.sid)).toHaveCount(1);
    } finally {
      fixture.cleanup();
    }
  });

  test('does not expose model-change controls for Codex CLI sessions', async ({ page }) => {
    const fixture = await createCodexFixtureSession(page, 'MODEL_CHIP_READONLY_READY');
    try {
      const root = page.locator(`[id="term-${fixture.sid}"]`);
      await expect(modelChip(page, fixture.sid)).toBeVisible();
      await expect(root.locator('.model-switch-select')).toHaveCount(0);
      await expect(root.locator('.model-command-trigger')).toHaveCount(0);

      await page.evaluate(() => {
        const ws = window._ctmState?.ws;
        window.__modelChipSentMessages = [];
        if (!ws || ws.__modelChipWrapped) return;
        const originalSend = ws.send.bind(ws);
        ws.send = (data) => {
          try { window.__modelChipSentMessages.push(JSON.parse(data)); } catch {}
          return originalSend(data);
        };
        ws.__modelChipWrapped = true;
      });

      await modelChip(page, fixture.sid).click();
      await expect(page.locator('.ctm-model-picker')).toBeVisible();
      await page.keyboard.press('Escape');

      const messages = await page.evaluate(() => window.__modelChipSentMessages || []);
      expect(messages.some((m) => m.type === 'model-change')).toBe(false);
      expect(messages.some((m) => m.type === 'input' && String(m.data || '').includes('$model'))).toBe(false);
      expect(messages.some((m) => m.type === 'input' && String(m.data || '').includes('/model'))).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });

  test('does not render a model status for plain shell sessions', async ({ page }) => {
    const sid = await createSession(page, process.execPath, [
      '-e',
      'console.log("SHELL_MODEL_STATUS_READY"); setInterval(() => {}, 1000);',
    ]);
    await waitForTerminalOutput(page, 'SHELL_MODEL_STATUS_READY', { sessionId: sid });

    await expect(modelChip(page, sid)).toHaveCount(0);
    await expect(modelUsageArrow(page, sid)).toHaveCount(0);
  });

  // A Claude session's chip renders the server-shipped truth — resolved model
  // text, a policy/alias/1M tag, and a provenance tooltip — instead of a static "set in this
  // agent's CLI" claim. The legacy contract this case names is reachable only
  // when a row carries NO authority key (coding-session-model-presentation.js:292-294, 352-362):
  //   * the policy tag: the typed decoration can only ever emit 'Alias: <selection>'
  //     (coding-session-model-presentation.js nativeModelChipDecoration), so `model_selected:
  //     'opusplan'` → 'Plan mode' (model-chip-label.js headline) paints only on the legacy chip;
  //   * the spaced provenance tooltip: the typed title pushes the raw source verbatim, while the
  //     ':'→' ' conversion lives only in the legacy CtmModelChip.title (model-chip-label.js).
  // The render server always ships the explicit-null envelope for this codex-named fixture and
  // onSessionsList replaces meta from every `sessions` row (index.html:24453), so the row is
  // rewritten at the WebSocket boundary before the page sees it — nothing is written in-page.
  test('renders the resolved model, a Plan mode tag, and provenance tooltip for a Claude session', async ({ page }) => {
    const sessionId = crypto.randomUUID();
    const rewrite = await installSessionRowRewrite(page, { sessionId, rewriteRow: legacyClaudeRow });
    // The describe's beforeEach opened a socket BEFORE the route existed; this navigation opens the routed one.
    await openCTM(page);
    const fixture = await createCodexFixtureSession(page, 'MODEL_CHIP_CLAUDE_TRUTH_READY', { id: sessionId });
    try {
      const chip = modelChip(page, fixture.sid);
      await expect(chip).toBeVisible();
      await expect(chip).toContainText('❋ Opus 5');
      await expect(chip.locator('.model-chip-tag')).toHaveText('Plan mode');
      await expect(chip).toHaveAttribute('title', /Source: hook PostModelSwitch/);

      const staleTitles = await page.evaluate(() =>
        Array.from(document.querySelectorAll('.model-switch-chip')).map((el) => el.title));
      expect(staleTitles.some((t) => t.includes('set in this agent'))).toBe(false);

      // Falsifier: the rewrite was exercised, and the client holds the rewritten row.
      const counts = rewrite.counts();
      expect(rewrittenListFrames(counts), 'the rewrite must have seen a sessions frame carrying the fixture row').toBeGreaterThanOrEqual(1);
      const clientRow = await page.evaluate(({ id, keys }) => {
        const s = window._ctmState.sessions.get(id);
        return {
          authority: keys.filter((k) => Object.hasOwn(s.meta, k) || Object.hasOwn(s, k)),
          model_id: s.meta.model_id, model_selected: s.meta.model_selected, model_source: s.meta.model_source,
        };
      }, { id: fixture.sid, keys: AUTHORITY_KEYS });
      expect(clientRow).toEqual({ authority: [], model_id: 'claude-opus-5', model_selected: 'opusplan', model_source: 'hook:PostModelSwitch' });

      // A warm model registry still owns the headline TEXT; the shared chip helper only
      // contributes the tags. Seed the cache in-page (no server route). The registry is not session
      // meta, so no frame can revert it.
      await page.evaluate((sid) => {
        window._modelRegistryById.set('claude-opus-5', { id: 'claude-opus-5', display_name: 'Opus 5 Preview' });
        window.populateModelSwitcher(sid);
      }, fixture.sid);
      await expect(chip).toContainText('❋ Opus 5 Preview');
      await expect(chip.locator('.model-chip-tag')).toHaveText('Plan mode');
      await page.evaluate(() => { window._modelRegistryById.clear(); });
    } finally {
      fixture.cleanup();
    }
  });

  // Contract of the pure rewrite (no page): identity on untouched frames, one row rewritten, nothing else.
  test('session-row rewrite: rewrites only the fixture row and returns other frames byte-identical', async () => {
    const { rewriteFrameText } = require('../helpers/session-row-rewrite');
    const sid = 'fixture-sid';
    const mark = (row) => Object.assign(row, { marked: true });
    const other = JSON.stringify({ type: 'sessions', sessions: [{ id: 'a' }, { id: 'b', model_owner: null }] });
    expect(rewriteFrameText(other, sid, mark).text).toBe(other);
    expect(rewriteFrameText('not json', sid, mark).text).toBe('not json');
    expect(rewriteFrameText('[1,2]', sid, mark).text).toBe('[1,2]');
    const buf = Buffer.from('x');
    expect(rewriteFrameText(buf, sid, mark).text).toBe(buf);
    const created = JSON.stringify({ type: 'created', id: sid, model_owner: null });
    expect(JSON.parse(rewriteFrameText(created, sid, mark).text)).toEqual({ type: 'created', id: sid, model_owner: null, marked: true });
    const list = JSON.stringify({ type: 'sessions', sessions: [{ id: 'a', x: 1 }, { id: sid, model_owner: null }] });
    const out = rewriteFrameText(list, sid, mark);
    expect(out).toMatchObject({ rewritten: true, type: 'sessions' });
    expect(JSON.parse(out.text).sessions).toEqual([{ id: 'a', x: 1 }, { id: sid, model_owner: null, marked: true }]);
    const createdOther = JSON.stringify({ type: 'created', id: 'other' });
    expect(rewriteFrameText(createdOther, sid, mark).text).toBe(createdOther);
    // A `sessions-delta` upsert row gets the same transform; other deltas stay byte-identical.
    const delta = JSON.stringify({ type: 'sessions-delta', listSeq: 2, baseSeq: 1, upsert: [{ id: 'a', x: 1 }, { id: sid, model_owner: null }], remove: [], order: ['a', sid] });
    const deltaOut = rewriteFrameText(delta, sid, mark);
    expect(deltaOut).toMatchObject({ rewritten: true, type: 'sessions-delta' });
    expect(JSON.parse(deltaOut.text).upsert).toEqual([{ id: 'a', x: 1 }, { id: sid, model_owner: null, marked: true }]);
    const deltaOther = JSON.stringify({ type: 'sessions-delta', listSeq: 3, baseSeq: 2, upsert: [{ id: 'b' }], remove: [], order: ['b'] });
    expect(rewriteFrameText(deltaOther, sid, mark).text).toBe(deltaOther);
  });

  // The client-contract desktop half of the canonical owner / observation health / current-owner
  // switch evidence. The first typed payload arrives through the REAL created frame; the later health-only updates arrive
  // through the REAL sessions-list handler with the complete inventory (so the same surface is
  // repainted, never re-created) — never a manual populateModelSwitcher. The chip, the picker detail
  // and the retained screenshot/HTML artifacts are asserted on the real DOM. Viewing, navigating and
  // any inventory update post no model change.
  test('a typed owner client rejects a foreign ledger, repaints health-only updates, and never posts a model change', async ({ page }, testInfo) => {
    const sessionId = crypto.randomUUID();
    // The dev server ALSO ships real `sessions` frames for this fixture (model_owner: null,
    // health owner_unavailable), and the client's onSessionsList replaces session.meta wholesale
    // (public/index.html:24453) — so a late real row would replace the typed facts delivered below
    // and paint "Model unavailable". Pin this one session's row at the WebSocket boundary to the
    // payload most recently delivered in-page, leaving every other row and frame untouched.
    let pinned = null;
    const rewrite = await installSessionRowRewrite(page, {
      sessionId,
      rewriteRow: (row) => (pinned ? Object.assign(row, pinned) : row),
    });
    // The describe's beforeEach opened a socket BEFORE the route existed; this navigation opens the routed one.
    await openCTM(page);
    const fixture = await createCodexFixtureSession(page, 'MODEL_CHIP_TYPED_AUTHORITY_READY', { id: sessionId });
    const other = await createCodexFixtureSession(page, 'MODEL_CHIP_TYPED_AUTHORITY_OTHER');
    const sessionTab = (id) => page.locator(`#tabbar .tab[data-session-id="${id}"]`).first();
    // The session's OWN owner tuple: ctmSessionId is the real session id, so the surface check holds.
    const owner = (providerSessionId) => ({ ctmSessionId: fixture.sid, agentType: 'codex', providerSessionId, processGeneration: 1 });
    const fact = (value, observedAtMs, providerId = 'openai') => ({
      value, selectionKind: 'concrete', source: 'codex:thread-settings', observedAtMs, providerId, effort: 'high',
    });
    // The ledger's own facts are the ONLY source of a qualified model for that provider thread, so the
    // model AND its provider are parameters: the session's own thread records Sol on openai, while the
    // foreign thread below records the DeepSeek model it served — on deepseek, never the live raw value.
    const ledger = (providerSessionId, model = 'gpt-6.1-sol', providerId = 'openai') => ({
      ctmSessionId: fixture.sid, agentType: 'codex', providerSessionId, processGeneration: 1, revision: 5,
      selection: fact(model, 1000, providerId), resolved: fact(model, 1000, providerId), lastCompletedTurn: fact(model, 2000, providerId),
    });
    const receipt = () => ({
      id: 42, owner: owner('fixture-current'), hook: 'PostModelSwitch', providerSource: 'codex:thread-settings',
      fromModel: 'gpt-5.6-terra', toModel: 'gpt-6.1-sol', requestedModel: null,
      receivedAtMs: 1700000000000, observationRevision: 5, evidenceId: 'ev-typed-1',
    });
    // One page-side reader both delivery paths use: the facts the CLIENT holds (never the fixture
    // object) plus the presentation the chip and picker actually render.
    const installReader = () => page.evaluate(() => {
      window.__typedClientRead = function (sessionId) {
        const after = window._ctmState.sessions.get(sessionId);
        const presentation = window.CtmSessionModelPicker.leadPresentationForSession(sessionId, after.meta.model_id);
        return {
          revision: after.meta.model_state && after.meta.model_state.revision,
          owner: after.meta.model_owner,
          health: after.meta.model_observation_health,
          modelId: presentation.modelId, state: presentation.state, authorityKnown: presentation.authorityKnown,
          source: presentation.source, providerId: presentation.providerId,
          historical: presentation.historical, switchEvent: presentation.switchEvent,
        };
      };
    });
    // Deliver the agreed typed payload through the session's OWN created frame (its launch ack).
    // Pin the same payload at the transport boundary FIRST, so a real frame landing after this
    // delivery repaints the same typed facts instead of the server's unqualified row.
    const send = (payload) => { pinned = payload; return page.evaluate(({ sessionId, fields }) => {
      const session = window._ctmState.sessions.get(sessionId);
      window.onCreated(Object.assign({
        type: 'created', id: sessionId, agentType: 'codex',
        label: session.meta.label, title: session.meta.title, cwd: session.meta.cwd,
        pid: session.meta.pid, cmd: session.meta.cmd, args: session.meta.args,
      }, fields));
      return window.__typedClientRead(sessionId);
    }, { sessionId: fixture.sid, fields: payload }); };
    // A health-only update is an INVENTORY update of the session that already exists: feed the REAL
    // sessions-list handler (the same inventory pattern used elsewhere in this suite) the COMPLETE inventory — every other
    // fixture keeps its own current metadata, so nothing is disposed — with this session's row patched.
    // The terminal surface is not recreated, so the chip must be the SAME element before and after.
    const sendInventory = (patch) => { pinned = patch; return page.evaluate(async ({ sessionId, fields }) => {
      const sessions = Array.from(window._ctmState.sessions.entries()).map(([id, session]) =>
        id === sessionId ? { ...(session.meta || {}), id, ...fields } : { ...(session.meta || {}), id });
      await window.onSessionsList({ __test: true, sessions });
      return window.__typedClientRead(sessionId);
    }, { sessionId: fixture.sid, fields: patch }); };
    try {
      const chip = modelChip(page, fixture.sid);
      const lead = chip.locator('.model-chip-lead');
      // Same-NODE identity: the marker holds the element object itself, so a re-created chip (even an
      // identical-looking one) fails the comparison.
      const rememberChip = () => chip.evaluate((el) => { window.__typedChipNode = el; return true; });
      const chipIsSameNode = () => chip.evaluate((el) => el === window.__typedChipNode);
      await installReader();
      await expect(chip).toBeVisible();

      // (a) A typed CURRENT owner whose ledger belongs to another provider thread: historical only.
      const foreign = await send({
        model_id: 'deepseek-v3', model_provider: 'deepseek', model_owner: owner('fixture-current'),
        model_observation_health: { status: 'current', reason: null, owner: owner('fixture-current'), lastSuccessRevision: 5 },
        model_switch_event: receipt(),
        model_state: ledger('fixture-old', 'deepseek-v3', 'deepseek'),
      });
      expect(foreign.modelId).toBe(null);
      expect(foreign.state).toBe('unknown');
      expect(foreign.authorityKnown).toBe(false);
      expect(foreign.source).toBe(null);
      expect(foreign.providerId).toBe(null);
      expect(foreign.historical).toEqual({ modelId: 'deepseek-v3', providerId: 'deepseek', source: 'codex:thread-settings', observedAtMs: 2000 });
      expect(foreign.switchEvent && foreign.switchEvent.toModel).toBe('gpt-6.1-sol');
      // All four facts describe ONE paint of a synthetic created frame. Read them
      // together so an unrelated live inventory repaint cannot land between four
      // separate locator waits and make the assertions describe different frames.
      await expect.poll(() => chip.evaluate((el) => {
        const title = el.getAttribute('title') || '';
        return {
          unavailable: (el.querySelector('.model-chip-lead')?.textContent || '').includes('Model unavailable'),
          historical: title.includes('Historical: deepseek-v3'),
          source: title.includes('Historical source: codex:thread-settings'),
          switchEvent: title.includes('Last recorded switch: gpt-5.6-terra → gpt-6.1-sol'),
        };
      })).toEqual({ unavailable: true, historical: true, source: true, switchEvent: true });
      // The picker agrees with the chip, and no row is badged Current for the rejected ledger.
      await chip.click();
      await expect(page.locator('.ctm-model-picker')).toBeVisible();
      // `.memda-model-config` is filled by the active tab's ASYNC loadRows (model-picker.js
      // load() -> renderDetail() runs in the promise handler), so the pane is legitimately
      // empty for the first frames after the popover becomes visible. Poll for the detail
      // instead of asserting synchronously; the walk is bounded by the config's own
      // expect.timeout (playwright.config.js:28), not by a shorter per-assertion deadline.
      await expect(page.locator('.memda-model-config')).toContainText('Model unavailable');
      await expect(page.locator('.ctm-model-picker [role="option"] .memda-model-tag').filter({ hasText: /^Current$/ })).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath('typed-owner-desktop-foreign-ledger.png') });
      // Evidence names THIS session's chip (several fixtures are mounted at once).
      const foreignHtml = await page.evaluate((sessionId) => {
        const picker = document.querySelector('.ctm-model-picker');
        const chipEl = document.querySelector(`.model-switch-chip[data-session-id="${sessionId}"]`);
        return `${chipEl ? chipEl.outerHTML : ''}\n${picker ? picker.outerHTML : ''}`;
      }, fixture.sid);
      fs.writeFileSync(testInfo.outputPath('typed-owner-desktop-foreign-ledger.html'), foreignHtml);
      await testInfo.attach('typed-owner-desktop-foreign-ledger.html', { path: testInfo.outputPath('typed-owner-desktop-foreign-ledger.html'), contentType: 'text/html' });
      await page.keyboard.press('Escape');
      await expect(page.locator('.ctm-model-picker')).toHaveCount(0);

      // (b) The session's own owner + current health, delivered as an INVENTORY update of the existing
      // session (same surface, no re-creation): the matching ledger is the current model again.
      await rememberChip();
      const current = await sendInventory({
        model_id: 'gpt-6.1-sol', model_provider: 'openai', model_owner: owner('fixture-current'),
        model_observation_health: { status: 'current', reason: null, owner: owner('fixture-current'), lastSuccessRevision: 5 },
        model_switch_event: receipt(),
        model_state: ledger('fixture-current'),
      });
      expect(current.modelId).toBe('gpt-6.1-sol');
      expect(current.authorityKnown).toBe(true);
      await expect(lead).toContainText(/GPT-6\.1[-\s]?Sol/i);
      await expect(chip).not.toHaveClass(/model-stale/);
      // The inventory update repainted the SAME chip element (never a re-created surface).
      expect(await chipIsSameNode()).toBe(true);

      // (c) A health-ONLY partial inventory update: same model id, same ledger revision, never confirmed.
      const partial = await sendInventory({
        model_id: 'gpt-6.1-sol', model_provider: 'openai', model_owner: owner('fixture-current'),
        model_observation_health: { status: 'partial', reason: 'scan_partial', owner: owner('fixture-current'), lastSuccessRevision: 5 },
        model_switch_event: receipt(),
        model_state: ledger('fixture-current'),
      });
      expect(partial.revision).toBe(current.revision);
      expect(partial.modelId).toBe('gpt-6.1-sol');
      expect(partial.state).toBe('last-observed');
      await expect(lead).toContainText(/GPT-6\.1[-\s]?Sol/i);
      await expect(chip).toHaveClass(/model-stale/);
      await expect(chip).toHaveAttribute('title', /Health: partial/);
      await expect(chip).toHaveAttribute('title', /Last recorded switch/);
      expect(await chipIsSameNode()).toBe(true);
      await page.screenshot({ path: testInfo.outputPath('typed-owner-desktop-inventory-partial.png') });
      const partialHtml = await page.evaluate((sessionId) => {
        const chipEl = document.querySelector(`.model-switch-chip[data-session-id="${sessionId}"]`);
        return chipEl ? chipEl.outerHTML : '';
      }, fixture.sid);
      fs.writeFileSync(testInfo.outputPath('typed-owner-desktop-inventory-partial.html'), partialHtml);
      await testInfo.attach('typed-owner-desktop-inventory-partial.html', { path: testInfo.outputPath('typed-owner-desktop-inventory-partial.html'), contentType: 'text/html' });

      // (d) A health-only RECOVERY inventory update with the same model id and ledger revision.
      const recovered = await sendInventory({
        model_id: 'gpt-6.1-sol', model_provider: 'openai', model_owner: owner('fixture-current'),
        model_observation_health: { status: 'current', reason: null, owner: owner('fixture-current'), lastSuccessRevision: 6 },
        model_switch_event: receipt(),
        model_state: ledger('fixture-current'),
      });
      expect(recovered.revision).toBe(current.revision);
      expect(recovered.modelId).toBe('gpt-6.1-sol');
      await expect(chip).not.toHaveClass(/model-stale/);
      await expect(chip).not.toHaveAttribute('title', /Health:/);
      expect(await chipIsSameNode()).toBe(true);

      // (e) The activity heartbeat's token badge rides the same truthful label, and an ordinary tab
      // round trip repaints both without changing the meaning. Delivered through the real heartbeat
      // entry point (`onSessionActivity` -> `_applySessionTokens`), as the activity-heartbeat case above does.
      await page.evaluate((sessionId) => {
        window.onSessionActivity({ sessions: [{ id: sessionId, tokens: {
          ctx: 420000, total: 420000, cumulativeTotal: 420000, window: 840000, ctxPct: 50, exact: true,
          costUsd: 3.5, label: '420k', contextLabel: '420k', source: 'server:heartbeat',
        } }] });
      }, fixture.sid);
      await expect(chip.locator('.model-token-badge')).toHaveCount(1);
      await sessionTab(other.sid).click();
      await sessionTab(fixture.sid).click();
      await expect(lead).toContainText(/GPT-6\.1[-\s]?Sol/i);
      await expect(chip.locator('.model-token-badge')).toHaveCount(1);
      await expect(chip).not.toHaveAttribute('title', /Health:/);

      // Falsifier: the pin was exercised — a real `sessions` frame carrying the fixture row did
      // cross the transport boundary, so the typed facts above survived a real repaint path.
      expect(rewrittenListFrames(rewrite.counts()), 'the rewrite must have seen a sessions frame carrying the fixture row').toBeGreaterThanOrEqual(1);

      // Viewing and navigating never mutate the session's model.
      expect(pickerPosts).toHaveLength(0);
    } finally {
      other.cleanup();
      fixture.cleanup();
    }
  });


  // The picker's two per-owner
  // reads — the small native options GET and the routed catalog walk — are scoped to the physical
  // provider owner. A NEW owner on the SAME CTM session slot (a new provider thread, delivered here
  // through the REAL sessions-list inventory handler, never a manual populateModelSwitcher) must
  // re-read its own snapshot and re-walk; the replaced owner's answers never paint, and nothing posts a
  // model change. The explicit invalidation stimulus is the EXPORTED invalidateCatalog facade — exactly
  // that (facade coverage), not a live model-registry/provider WebSocket event. The private reads run
  // through the page's own genuine CTMRootPrivateAccess verifier: verifyCurrent is never stubbed to an
  // unconditional true. The final phase holds a routed walk across an invalidation + close and RECORDS
  // that the page aborted it (never claiming an aborted read was processed); the strongest
  // late-settlement proof — an unabortable held promise — lives in the unit cases above.
  test('a new provider thread on the same session re-reads both reads and the replaced owner cannot paint', async ({ page }, testInfo) => {
    const fixture = await createCodexFixtureSession(page, 'OWNER_THREAD_READY');
    const chip = modelChip(page, fixture.sid);
    const picker = page.locator('.ctm-model-picker');
    const owner = (providerSessionId) => ({ ctmSessionId: fixture.sid, agentType: 'codex', providerSessionId, processGeneration: 1 });
    const health = (tuple) => ({ status: 'current', reason: null, owner: tuple, lastSuccessRevision: 1 });
    const deferred = () => {
      let release;
      const promise = new Promise((resolve) => { release = resolve; });
      return { promise, release };
    };
    const optionsReads = [];
    const walkReads = [];
    // Every gate this scenario creates, so a failing (expected-RED) assertion can never strand a route
    // handler that is still holding a response.
    const openGates = [];
    const gateFor = () => { const gate = deferred(); openGates.push(gate); return gate; };
    const releaseAll = () => { for (const gate of openGates.splice(0)) gate.release(); };
    // A page-side abort probe over the page's REAL fetch (the private transport resolves root.fetch
    // lazily per picker open), so "the disposed view aborted its in-flight walk" is an observation of the
    // page's own AbortSignal — never a claim that an aborted read was processed.
    await page.evaluate(() => {
      const probe = window.__walkAbortProbe = { signals: 0, aborted: false };
      const original = window.fetch.bind(window);
      window.fetch = (input, init = {}) => {
        const url = new URL(typeof input === 'string' ? input : input.url, location.href);
        if (!url.pathname.startsWith('/api/models/coding-catalog')) return original(input, init);
        const signal = init.signal || (typeof Request !== 'undefined' && input instanceof Request ? input.signal : null);
        probe.signals += 1;
        if (signal) signal.addEventListener('abort', () => { probe.aborted = true; }, { once: true });
        return original(input, init);
      };
    });
    const walkAborted = () => page.evaluate(() => window.__walkAbortProbe.aborted === true);
    // A real observer for the zero-write claim: delegate-prefs writes are recorded, then answered by the
    // beforeEach stub exactly as before (fallback), so no existing response behavior changes.
    const delegateWrites = [];
    await page.route('**/api/models/delegate-prefs**', (route) => {
      const method = route.request().method();
      if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') delegateWrites.push(method);
      return route.fallback();
    });
    const optionsBody = (read) => ({
      ok: true, agent: 'codex', source: 'codex-app-server', not_switchable_count: 0,
      cli_default: { value: read === 2 ? 'gpt-5.6-sol' : 'gpt-5.6-terra', source: 'codex-config' },
      rows: read === 2
        ? [{ value: 'gpt-5.6-sol', label: 'Owner B Sol', kind: 'model', is_default: true }]
        : [{ value: 'gpt-5.6-terra', label: read === 3 ? 'Owner C Terra' : read >= 4 ? 'Owner D Terra' : 'Owner A Terra', kind: 'model', is_default: true }],
    });
    const catalogBody = (read) => {
      const name = read === 2 ? 'Owner B gateway' : read === 3 ? 'Owner C gateway' : read >= 4 ? 'Owner D gateway' : 'Owner A gateway';
      const provider = read === 2 ? 'zai' : 'deepseek';
      return {
        source: 'catalog', total_size: 1, next_page_token: '', counts: {},
        providers: [{ id: 'p-portkey', routable: true, upstream_apis: ['openai-chat'] }],
        models: [{
          catalog_id: provider + '|own', model_id: 'own-' + provider, display_name: name, provider_type: provider,
          provider_name: provider === 'zai' ? 'Z.ai' : 'DeepSeek', identity_id: provider + '/own', route_count: 1, coding_capable: true,
          routes: [{ provider_id: 'p-portkey', model_id: 'own-' + provider, connection_kind: 'portkey', has_key: true }],
        }],
      };
    };
    // Registered after the beforeEach stub, so these are the answers this session's picker reads.
    await page.route(/\/api\/sessions\/[^/]+\/lead-model\/options/, async (route) => {
      const read = optionsReads.length + 1;
      const gate = gateFor();
      optionsReads.push(gate);
      await gate.promise;
      // A held request whose view was disposed is aborted by the page: the late fulfil is expected to fail.
      try { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(optionsBody(read)) }); }
      catch { /* expected: the disposed view aborted this held request */ }
    });
    await page.route(/\/api\/models\/coding-catalog/, async (route) => {
      const read = walkReads.length + 1;
      const gate = gateFor();
      walkReads.push(gate);
      await gate.promise;
      try { await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(catalogBody(read)) }); }
      catch { /* expected: the disposed view aborted this held request */ }
    });
    // This UI-only scenario supplies provider owners; its script-backed server session has none.
    // Keep that fixture data consistent when ordinary inventory frames arrive. The real inventory
    // handler, private verifier, owner transitions, cache reads and view retirement all still run.
    // The synthetic-ownership scenario further below separately qualifies ownership from actual provider processes and durable rows.
    await page.evaluate((sessionId) => {
      const fixture = { sessionId, fields: null, original: window.onSessionsList };
      fixture.receive = function (message, options) {
        if (fixture.fields && Array.isArray(message?.sessions)) {
          message = { ...message, sessions: message.sessions.map((row) =>
            row.id === fixture.sessionId ? { ...row, ...fixture.fields } : row) };
        }
        return fixture.original.call(this, message, options);
      };
      window.__fixtureInventory = fixture;
      window.onSessionsList = fixture.receive;
    }, fixture.sid);
    const publishOwner = (providerSessionId) => page.evaluate(async ({ sessionId, fields }) => {
      window.__fixtureInventory.fields = fields;
      const sessions = Array.from(window._ctmState.sessions.entries()).map(([id, session]) =>
        id === sessionId ? { ...(session.meta || {}), id, ...fields } : { ...(session.meta || {}), id });
      await window.onSessionsList({ __test: true, sessions });
    }, { sessionId: fixture.sid, fields: { agentType: 'codex', model_owner: owner(providerSessionId), model_observation_health: health(owner(providerSessionId)) } });
    const storedOwnerThread = () => page.evaluate((sessionId) => window._ctmState.sessions.get(sessionId)?.meta?.model_owner?.providerSessionId || null, fixture.sid);

    try {
      await expect(chip).toBeVisible();
      // The scenario's starting owner is the injected owner A, published through the page's own
      // sessions-list handler — not whatever metadata the fixture happened to carry.
      await publishOwner('owner-thread-a');
      await expect.poll(storedOwnerThread, { message: 'the page stored owner A on its own session row' }).toBe('owner-thread-a');
      // (1) The first owner reads its own snapshot and walks its own catalog. The real Lead tab reaches
      // the shared catalog only AFTER the native options answer is accepted, so this releases the native
      // read first and asserts the walk started only then — never a speculative parallel read.
      await chip.click();
      await expect(picker).toBeVisible();
      await expect.poll(() => optionsReads.length, { message: 'the first open reads the native options' }).toBe(1);
      optionsReads[0].release();
      await expect(picker).toContainText('Owner A Terra');
      await expect.poll(() => walkReads.length, { message: 'the first open walks the catalog once its snapshot is accepted' }).toBe(1);
      walkReads[0].release();
      await expect(picker).toContainText('Owner A gateway');
      await page.screenshot({ path: testInfo.outputPath('owner-reads-desktop-owner-a.png') });
      await page.keyboard.press('Escape');
      await expect(picker).toHaveCount(0);

      // (2) A new provider thread on the same CTM session slot: both reads are this owner's own.
      await publishOwner('owner-thread-b');
      await expect.poll(storedOwnerThread, { message: 'the page stored owner B before the popover reopens' }).toBe('owner-thread-b');
      await chip.click();
      await expect(picker).toBeVisible();
      await expect.poll(() => optionsReads.length, { message: 'a new provider thread re-reads its own native options' }).toBe(2);
      optionsReads[1].release();
      await expect(picker).toContainText('Owner B Sol');
      await expect.poll(() => walkReads.length, { message: 'and re-walks the routed catalog once its snapshot is accepted' }).toBe(2);
      walkReads[1].release();
      await expect(picker).toContainText('Owner B gateway');
      await expect(picker).not.toContainText('Owner A Terra');
      await expect(picker).not.toContainText('Owner A gateway');

      // (3) The exported invalidateCatalog facade invalidates BOTH reads for the same owner.
      await page.evaluate(() => window.CtmSessionModelPicker.invalidateCatalog());
      await page.keyboard.press('Escape');
      await expect(picker).toHaveCount(0);
      await chip.click();
      await expect(picker).toBeVisible();
      await expect.poll(() => optionsReads.length, { message: 'the facade invalidation re-reads the native options' }).toBe(3);
      optionsReads[2].release();
      await expect(picker).toContainText('Owner C Terra');
      await expect.poll(() => walkReads.length, { message: 'and re-walks the catalog once its snapshot is accepted' }).toBe(3);
      walkReads[2].release();
      await expect(picker).toContainText('Owner C gateway');

      // (4) A read held ACROSS an invalidation. The accepted policy REUSES a completed same-owner catalog
      // across views, so the held phase needs its own explicit invalidation to have a walk to hold; the
      // second invalidation (while walk 4 is still in flight) is the real stale-operation stimulus: the
      // popover closes, the page disposes the view and aborts that request — recorded here as an abort,
      // never claimed as a processed answer — and the next popover must read/walk for itself.
      await page.keyboard.press('Escape');
      await expect(picker).toHaveCount(0);
      await page.evaluate(() => window.CtmSessionModelPicker.invalidateCatalog());
      await chip.click();
      await expect(picker).toBeVisible();
      await expect.poll(() => optionsReads.length, { message: 'the held phase reads its own native options' }).toBe(4);
      optionsReads[3].release();
      await expect(picker).toContainText('Owner D Terra');
      await expect.poll(() => walkReads.length, { message: 'and starts its own routed walk because the catalog was invalidated' }).toBe(4);
      await page.evaluate(() => window.CtmSessionModelPicker.invalidateCatalog());
      await page.keyboard.press('Escape');
      await expect(picker).toHaveCount(0);
      await expect.poll(walkAborted, { message: 'the disposed view aborted its in-flight catalog walk' }).toBe(true);
      await chip.click();
      await expect(picker).toBeVisible();
      await expect.poll(() => optionsReads.length, { message: 'the post-invalidation popover reads again' }).toBe(5);
      optionsReads[4].release();
      await expect.poll(() => walkReads.length, { message: 'and walks again' }).toBe(5);
      walkReads[4].release();
      await expect(picker).toContainText('Owner D Terra');
      await expect(picker).toContainText('Owner D gateway');
      await expect(picker).not.toContainText('Owner A ');

      // Retained evidence: a real PNG plus the picker/chip HTML, written and attached by PATH.
      await page.screenshot({ path: testInfo.outputPath('owner-reads-desktop-invalidated.png') });
      const markup = await page.evaluate((sessionId) => {
        const pickerEl = document.querySelector('.ctm-model-picker');
        const chipEl = document.querySelector(`.model-switch-chip[data-session-id="${sessionId}"]`);
        return `${chipEl ? chipEl.outerHTML : ''}\n${pickerEl ? pickerEl.outerHTML : ''}`;
      }, fixture.sid);
      fs.writeFileSync(testInfo.outputPath('owner-reads-desktop-invalidated.html'), markup);
      await testInfo.attach('owner-reads-desktop-invalidated.html', { path: testInfo.outputPath('owner-reads-desktop-invalidated.html'), contentType: 'text/html' });

      // Opening, invalidating, closing and reopening never mutates the session's model.
      expect(pickerPosts).toHaveLength(0);
      expect(delegateWrites).toHaveLength(0);
    } finally {
      releaseAll();
      await page.evaluate(() => {
        const fixture = window.__fixtureInventory;
        if (fixture && window.onSessionsList === fixture.receive) window.onSessionsList = fixture.original;
        delete window.__fixtureInventory;
      });
      fixture.cleanup();
    }
  });

});

// ═══ Synthetic provider ownership, restart and display qualification ═══════════════════════════
//
// This is a SIBLING describe on purpose: the toolbar describe above stubs the lead-model OPTIONS GET and fulfils the lead-model
// POST with a fake queued request, so nothing about the real allocator -> child recipe -> native
// observation -> durable owner chain can be proved there.
//
// What is REAL here: actual WebSocket `createSession`, the real `claude`/`codex`-named fixture
// binary copied into the isolated home, the real CTM server, the real spawn allocator/generation,
// the real transcript decoder, the real hook bridge and the real durable model state. The fixture's
// `CTM_FAKE_MODEL_EVIDENCE` mode writes real provider files (Claude project JSONL, Codex rollout,
// Codex state DB) and paints bounded markers, so this qualifies CTM's complete ownership and display
// path -- against a SYNTHETIC provider. It is explicitly NOT a native provider qualification: no
// real CLI, auth, account or model is involved, and no opaque provider fallback policy is verified.
//
// The ONLY request instrumentation is a counting PASSTHROUGH on the one model-change POST
// (`/api/sessions/:id/lead-model`), which forwards to the real handler and never fulfils. Ownership,
// observation health, intent, confirmation and catalog reads are never stubbed.

test.describe('Synthetic provider ownership and display qualification', () => {
  let evidenceEnv = null;
  let receiptDir = null;
  let controlDir = null;
  let leadModelPosts = [];
  const frames = [];

  function setEvidenceEnv() {
    const info = getServerInfo();
    const base = path.join(info.dataDir, 'model-evidence');
    receiptDir = path.join(base, 'receipts');
    controlDir = path.join(base, 'controls');
    fs.mkdirSync(receiptDir, { recursive: true });
    fs.mkdirSync(controlDir, { recursive: true });
    evidenceEnv = {
      CTM_FAKE_MODEL_EVIDENCE: '1',
      CTM_FAKE_MODEL_RECEIPT_DIR: receiptDir,
      CTM_FAKE_MODEL_CONTROL_DIR: controlDir,
      // The selected checkout root: a respawned fixture reaches the real encoder/bridge/sqlite
      // driver from here, never from its own copied __dirname.
      CTM_FAKE_MODEL_SOURCE_ROOT: info.serverRoot || path.resolve(__dirname, '..', '..', '..'),
      // The `model-sync` scheduler job is the only producer of collector-backed model state
      // (adopted owners, appended transcript turns); the render harness disables the scheduler.
      CTM_DISABLE_SCHEDULER: '0',
    };
  }

  test.beforeAll(async () => {
    setEvidenceEnv();
    // Server-level so a startup-task RESPAWN (whose launch plan is built from the server's own env)
    // keeps the mode and the evidence paths. The per-session thread/marker/initial values ride the
    // control FILES under CTM_FAKE_MODEL_CONTROL_DIR, because a create-time env override is not
    // guaranteed to survive a durable respawn.
    await restartServer({ env: evidenceEnv });
  });

  test.beforeEach(async ({ page }) => {
    leadModelPosts = [];
    frames.length = 0;
    // An INDEPENDENT frame source: the real WebSocket stream. `created` / session-list frames are
    // normalized (volatile fields dropped, sorted keys), so the eleven-invariant capture can compare
    // the wire projection against the DOM/DB without reading any client-rendered state.
    page.on('websocket', (socket) => {
      socket.on('framereceived', (event) => {
        const raw = typeof event === 'string' ? event : event?.payload;
        if (typeof raw !== 'string' || raw.length > 200_000) return;
        let parsed;
        try { parsed = JSON.parse(raw); } catch { return; }
        if (!parsed || typeof parsed !== 'object') return;
        if (parsed.type === 'created') {
          frames.push(normalizeFrame('created', {
            id: parsed.id, cmd: parsed.cmd, args: parsed.args, cwd: parsed.cwd, agentType: parsed.agentType,
          }));
        }
      });
    });
    // List frames resolved through the client's own delta reconstruction (seeded before openCTM).
    await observeSessionListFrames(page, (msg) => {
      frames.push(normalizeFrame('sessions', {
        ids: msg.sessions.map((row) => row.id).filter(Boolean).sort(),
      }));
    });
    // A COUNTING PASSTHROUGH, never a fulfilment: production answers this request, and the URL carries
    // the session's own query string (`?token=...`), which an anchored `$` match rejects -- the count
    // then stays empty while the real POST happens, which is what hid the integration here.
    await page.route(/\/api\/sessions\/[^/]+\/lead-model(?:\?.*)?$/, async (route) => {
      if (route.request().method() === 'POST') {
        const sessionId = decodeURIComponent(new URL(route.request().url()).pathname.split('/')[3]);
        let body = null;
        try { body = JSON.parse(route.request().postData() || 'null'); } catch { body = 'unparsable'; }
        leadModelPosts.push({ sessionId, body });
      }
      return route.fallback();
    });
    await openCTM(page);
  });

  // Bounded normalization: only the fields the invariants compare, with sorted keys, so a frame can
  // be diffed/recorded without dumping provider payloads or prompt/settings contents.
  function normalizeFrame(type, fields) {
    const projected = {};
    for (const key of Object.keys(fields).sort()) {
      const value = fields[key];
      if (Array.isArray(value)) projected[key] = value.map((item) => (item === null || typeof item !== 'object' ? item : '<redacted>'));
      else if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) projected[key] = value;
    }
    return { type, fields: projected };
  }

  function createdFramesFor(sessionId) {
    return frames.filter((frame) => frame.type === 'created' && frame.fields.id === sessionId);
  }

  function writeControl(sessionId, control) {
    fs.writeFileSync(path.join(controlDir, `${sessionId}.json`), JSON.stringify(control));
    return control;
  }

  // A real minimal transcript, written the same way deferred-restore-input-release.spec.js does it,
  // so the launch's `--resume` target is a genuine live file the server can validate. The fixture
  // then APPENDS its own identity/turn records to this same file.
  //
  // `extraRecords` are written BEFORE the fixture appends its own records, which is
  // where a real CLI wrote them too: the restore-time pin backfill walks the file backwards and stops
  // at the FIRST structural `/model` echo it finds, so the seeded echo must be the record that
  // decides. One optional parameter here, rather than a second seeder, keeps the fixture path single.
  function seedTranscript(thread, cwd, extraRecords = []) {
    const { dataDir } = getServerInfo();
    const projectDir = claudeProjectDirForCwd(cwd, { homeDir: path.join(dataDir, 'home') });
    fs.mkdirSync(projectDir, { recursive: true });
    const transcript = path.join(projectDir, `${thread}.jsonl`);
    fs.writeFileSync(transcript, [
      {
        type: 'user', uuid: crypto.randomUUID(), cwd, sessionId: thread,
        message: { role: 'user', content: 'synthetic provider seed' },
      },
      ...extraRecords,
    ].map((record) => JSON.stringify(record)).join('\n') + '\n');
    return transcript;
  }

  // The Codex counterpart: `codex resume <id>` resolves the thread through its state DB
  // (~/.codex/state_5.sqlite, `threads`) and stats the rollout that row names
  // (lib/session-history.js locateCodexRollout:152-191 — a missing/unopenable DB is
  // `state_db_unavailable`). CTM runs the SAME lookup in its launch preflight BEFORE the provider
  // starts (lib/launch-plan-worker.js:523-530 -> `launch_rollout_index_pending`), so the fixture must
  // pre-seed the row + rollout exactly as the fake provider writes them at launch
  // (tests/fixtures/resume-agents/claude:464-526): one `session_meta` header carrying the thread id,
  // and the state row naming that file. Render isolation pins CODEX_HOME=<dataDir>/home/.codex.
  function seedCodexRollout(thread, cwd) {
    const { dataDir } = getServerInfo();
    const codexHome = path.join(dataDir, 'home', '.codex');
    const stamp = new Date().toISOString();
    const sessionsDir = path.join(codexHome, 'sessions', stamp.slice(0, 10));
    fs.mkdirSync(sessionsDir, { recursive: true });
    const rollout = path.join(sessionsDir, `rollout-${stamp.slice(0, 19).replace(/:/g, '-')}-${thread}.jsonl`);
    fs.writeFileSync(rollout, `${JSON.stringify({
      type: 'session_meta', timestamp: stamp, payload: { id: thread, cwd },
    })}\n`);
    const db = new Database(path.join(codexHome, 'state_5.sqlite'));
    try {
      db.exec('CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, model TEXT, model_provider TEXT, '
        + 'reasoning_effort TEXT, updated_at_ms INTEGER, name TEXT, title TEXT, rollout_path TEXT)');
      db.prepare('INSERT OR REPLACE INTO threads (id, model, model_provider, reasoning_effort, updated_at_ms, name, title, rollout_path) '
        + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(String(thread).toLowerCase(), null, 'openai', null, Date.now(), null, null, rollout);
    } finally {
      db.close();
    }
    return rollout;
  }

  async function createFixtureSession(page, { id = crypto.randomUUID(), thread, marker, initial, agent = 'claude', cwd = null, extraControl = {}, extraRecords = [] }) {
    const dir = cwd || fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `ctm-ownership-${marker}-`)));
    writeControl(id, { thread, marker, initial, ...extraControl });
    if (agent === 'claude') seedTranscript(thread, dir, extraRecords);
    if (agent === 'codex') seedCodexRollout(thread, dir);
    const args = agent === 'claude' ? ['--resume', thread] : ['resume', thread];
    const sid = await createSession(page, agent, args, { id, cwd: dir, cols: 120, rows: 30 });
    await waitForTerminalOutput(page, `MODEL_EVIDENCE_READY ${agent} ${marker}`, { sessionId: sid });
    return { sid, dir, thread, marker, initial, agent };
  }

  function readReceipts() {
    return fs.readdirSync(receiptDir).filter((name) => name.endsWith('.json')).sort()
      .map((name) => ({ name, body: JSON.parse(fs.readFileSync(path.join(receiptDir, name), 'utf8')) }));
  }

  function receiptsFor(marker) {
    return readReceipts().filter((row) => row.body.marker === marker);
  }

  // Every receipt this fixture writes must carry EXACTLY the whitelisted key set -- an accidental
  // whole-env dump, a credential or a private settings blob would add a key here and fail.
  const RECEIPT_KEYS = ['schemaVersion', 'agent', 'pid', 'marker', 'ctmSessionId', 'processGeneration',
    'providerThreadId', 'resumedArgvThread', 'cwd', 'initialModel', 'initialEvidence', 'argv', 'modelEnv',
    'modelExecutionRecipe', 'controlSources', 'configRoots', 'transcriptPath', 'codexStateDb',
    'providerFiles', 'events'];

  function assertWhitelistedReceipt(body) {
    expect(Object.keys(body).sort()).toEqual([...RECEIPT_KEYS].sort());
    expect(body.pid).toBeGreaterThan(0);
    expect(Number.isSafeInteger(body.processGeneration)).toBe(true);
    expect(body.providerThreadId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(body.ctmSessionId).toMatch(/^[0-9a-f-]{36}$/i);
    // Never a whole-env dump: the only env-shaped block is the bounded model-env whitelist.
    expect(Object.keys(body.modelEnv).sort())
      .toEqual(['CTM_FAKE_MODEL_INITIAL', 'CTM_FAKE_MODEL_THREAD', 'CTM_MODEL_PROCESS_GENERATION']);
  }

  /**
   * One observation of the eleven restart invariants, each from its OWN source and captured BEFORE
   * any tab probing (so the active tab / order recorded are the real ones). Called once before and
   * once after a restart; `assertInvariantsPreserved` is what evaluates them. The nonce probing
   * switches tabs, so the caller's original active tab is restored before returning.
   */
  async function captureSnapshot(page, testInfo, label, sessions) {
    const ids = sessions.map((session) => session.sid);
    const snapshot = { label, at: new Date().toISOString(), ids };
    const dom = await page.evaluate((wanted) => {
      const state = window._ctmState;
      const labels = {};
      for (const id of wanted) {
        const node = document.querySelector(`#tabbar .tab[data-session-id="${id}"]`);
        labels[id] = node ? node.textContent.replace(/\s+/g, ' ').trim().slice(0, 200) : null;
      }
      return {
        ids: [...state.sessions.keys()].sort(),
        count: state.sessions.size,
        domIds: [...document.querySelectorAll('#tabbar .tab[data-session-id]')]
          .map((node) => node.getAttribute('data-session-id')).filter((id) => wanted.includes(id)).sort(),
        tabOrder: state.tabOrder.filter((id) => state.sessions.has(id)),
        activeTab: state.activeTab,
        labels,
        titles: Object.fromEntries(wanted.map((id) => [id, state.sessions.get(id)?.meta?.title ?? null])),
      };
    }, ids);
    snapshot.dom = dom;
    snapshot.originalActiveTab = dom.activeTab;

    const terminal = {};
    const fingerprints = {};
    for (const session of sessions) {
      terminal[session.sid] = await getTerminalText(page, session.sid);
      fingerprints[session.sid] = [`${session.marker}:TURN-1`, `${session.marker}:TURN-2`, `${session.marker}:TURN-3`]
        .map((needle) => ({ needle, present: terminal[session.sid].includes(needle) }));
    }
    snapshot.terminal = terminal;
    snapshot.fingerprints = fingerprints;
    snapshot.lineSets = Object.fromEntries(Object.entries(terminal)
      .map(([id, text]) => [id, [...new Set(text.split('\n').map((line) => line.trim()).filter(Boolean))]]));

    // Invariant 11: the REAL provider source, read from disk (identity + painted markers).
    snapshot.providerFiles = {};
    for (const session of sessions) {
      const rows = receiptsFor(session.marker);
      const latest = rows[rows.length - 1]?.body || null;
      if (!latest) { snapshot.providerFiles[session.sid] = { present: false }; continue; }
      const exists = fs.existsSync(latest.transcriptPath);
      snapshot.providerFiles[session.sid] = {
        present: exists,
        bytes: exists ? fs.statSync(latest.transcriptPath).size : 0,
        text: exists ? fs.readFileSync(latest.transcriptPath, 'utf8') : '',
      };
    }

    // Invariant 6: an explicit per-tab nonce must come back through the parser as INPUT:<nonce>.
    snapshot.nonces = {};
    for (const id of ids) {
      const nonce = `PROBENONCE${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
      snapshot.nonces[id] = nonce;
      await switchTab(page, id);
      // Activation + snapshot restore settled is NOT the same statement as "this route may
      // forward a byte": the send path additionally requires the session's own input-admission
      // gate (`_admitTerminalProviderInput`, runtime-10.js:390-431) to accept, which needs the
      // server-originated state-sync frame for THIS session on the current socket generation.
      // Wait for that gate rather than racing it.
      await waitForTerminalInputAdmission(page, id);
      // Complete the probe input: a partial draft intentionally holds activation fitting and can
      // strand the later switchTab wait. The fixture echoes INPUT:<nonce> for either input form.
      await sendInput(page, `${nonce}\r`);
      await waitForTerminalOutput(page, `INPUT:${nonce}`, { sessionId: id });
      expect(await page.evaluate((sid) => {
        const s = window._ctmState.sessions.get(sid);
        return {
          draftLength: s._terminalInputDraft.text.length,
          draftHold: _terminalInputDraftHasContent(s),
        };
      }, id), 'the ownership probe must leave no active input draft that can hold activation layout').toEqual({ draftLength: 0, draftHold: false });
      snapshot.terminal[id] = await getTerminalText(page, id);
    }
    // The nonce probing must not move the baseline: restore the originally active tab.
    if (dom.activeTab) await switchTab(page, dom.activeTab);
    snapshot.activeSetting = await baseSetting('ui_active_session').catch(() => null);
    snapshot.tabOrderSetting = await baseSetting('ui_tab_order').catch(() => null);
    snapshot.store = readStoreInvariants(ids);
    snapshot.receipts = sessions.map((session) => ({
      sessionId: session.sid,
      marker: session.marker,
      rows: receiptsFor(session.marker).map((row) => ({
        name: row.name, pid: row.body.pid, generation: row.body.processGeneration,
        thread: row.body.providerThreadId, argv: row.body.argv, files: row.body.providerFiles,
        recipe: row.body.modelExecutionRecipe, initialEvidence: row.body.initialEvidence,
      })),
    }));
    snapshot.frames = createdFramesFor(ids[0]);
    return snapshot;
  }

  /**
   * Assert the eleven restart invariants ACROSS a restart. `missing` dimensions are reported
   * explicitly and never counted as a pass: a dimension this run cannot prove throws instead of
   * silently succeeding.
   */
  async function assertInvariantsPreserved(page, testInfo, before, after, sessions) {
    const ids = sessions.map((session) => session.sid);
    const report = { label: after.label, checked: {}, unknown: [] };
    const eq = (name, left, right) => {
      report.checked[name] = { before: left, after: right };
      expect(right, `invariant ${name}`).toEqual(left);
    };
    eq('1-count', before.dom.count, after.dom.count);
    eq('2-ids', before.dom.ids, after.dom.ids);
    eq('2-dom-ids', before.dom.domIds, after.dom.domIds);
    eq('3-order', before.dom.tabOrder, after.dom.tabOrder);
    eq('4-active', before.dom.activeTab, after.dom.activeTab);
    eq('5-labels', before.dom.labels, after.dom.labels);
    for (const session of sessions) {
      eq(`5-title-${session.marker}`, before.dom.titles[session.sid], after.dom.titles[session.sid]);
      // 6: the nonce really reached the parser in BOTH observations.
      expect(after.terminal[session.sid], `invariant 6 input response for ${session.marker}`)
        .toContain(`INPUT:${after.nonces[session.sid]}`);
      // 7: per-session scrollback overlap before vs after must be non-empty.
      const beforeLines = new Set(before.lineSets[session.sid]);
      const afterLines = new Set(after.lineSets[session.sid]);
      const shared = [...beforeLines].filter((line) => afterLines.has(line) && line.length > 0);
      report.checked[`7-overlap-${session.marker}`] = { shared: shared.length, sample: shared.slice(0, 3) };
      expect(shared.length, `invariant 7 scrollback overlap for ${session.marker}`).toBeGreaterThan(0);
      // 8: three distinct markers in the saved terminal AND in the real provider JSONL, both sides.
      for (const observation of [before, after]) {
        for (let turn = 1; turn <= 3; turn += 1) {
          const needle = `${session.marker}:TURN-${turn}`;
          expect(observation.terminal[session.sid], `invariant 8 terminal ${needle}`).toContain(needle);
          expect(observation.providerFiles[session.sid].present, `invariant 11 provider file for ${needle}`).toBe(true);
          expect(observation.providerFiles[session.sid].text, `invariant 8 provider JSONL ${needle}`).toContain(needle);
        }
      }
      report.checked[`8-fingerprints-${session.marker}`] = after.fingerprints[session.sid];
      // 11: identity + content of the real provider file.
      expect(after.providerFiles[session.sid].bytes, `invariant 11 provider file size for ${session.marker}`).toBeGreaterThan(0);
      expect(after.providerFiles[session.sid].text).toContain(session.thread);
    }
    // 9/10: the DB rows and the actual child receipt must name the same provider thread, generation
    // and canonical owner -- a null recipe or an unknown model may NOT pass a positive case.
    for (const session of sessions) {
      const receipts = after.receipts.find((row) => row.sessionId === session.sid).rows;
      expect(receipts.length, `a live fixture receipt for ${session.marker}`).toBeGreaterThan(0);
      const latest = receipts[receipts.length - 1];
      expect(latest.thread).toBe(session.thread);
      expect(latest.argv).toContain(session.thread);
      expect(latest.recipe, `validated execution recipe for ${session.marker}`).not.toBeNull();
      expect(latest.recipe).toMatchObject({
        ctmSessionId: session.sid, processGeneration: latest.generation, providerThreadId: session.thread,
        routeId: null, wireModelId: null, profileFingerprint: null, factsRevision: null,
      });
      expect(['claude-code', 'codex-cli']).toContain(latest.recipe.harness);
      const state = after.store.modelState.find((row) => row.ctm_session_id === session.sid) || null;
      expect(state, `durable model state for ${session.marker}`).not.toBeNull();
      expect(state.provider_session_id).toBe(session.thread);
      expect(state.process_generation).toBe(latest.generation);
      const task = after.store.startupTasks.find((row) => row.id === session.sid) || null;
      expect(task, `startup task for ${session.marker}`).not.toBeNull();
      expect(JSON.parse(task.args || '[]')).toContain(session.thread);
      const agentRow = after.store.agentSessions.find((row) => row.ctm_session_id === session.sid) || null;
      expect(agentRow, `agent session row for ${session.marker}`).not.toBeNull();
      expect(agentRow.agent_session_id).toBe(session.thread);
      const owner = await pollCanonical(page, session.sid, (facts) => facts.owner?.providerSessionId === session.thread,
        `canonical owner names ${session.marker}'s provider thread`);
      expect(owner.owner).toMatchObject({
        ctmSessionId: session.sid, providerSessionId: session.thread, processGeneration: latest.generation,
      });
      report.checked[`9-10-${session.marker}`] = { generation: latest.generation, thread: latest.thread, owner: owner.owner };
    }
    // Independent wire source: the real `created` frame for each session exists and names the pairing.
    for (const session of sessions) {
      const created = createdFramesFor(session.sid);
      report.checked[`frames-${session.marker}`] = created.length;
      expect(created.length, `a real created frame for ${session.marker}`).toBeGreaterThan(0);
    }
    // Base settings are an independent authority for order/active; record them, and require them to
    // agree when the server actually persisted a value.
    report.settings = { ui_tab_order: after.tabOrderSetting, ui_active_session: after.activeSetting };
    if (after.activeSetting) expect(after.activeSetting).toBe(after.dom.activeTab);

    const file = testInfo.outputPath(`ownership-${after.label}-invariants.json`);
    fs.writeFileSync(file, JSON.stringify({ before: stripSnapshot(before), after: stripSnapshot(after), report }, null, 2));
    await testInfo.attach(`ownership-${after.label}-invariants.json`, { path: file, contentType: 'application/json' });
    return report;
  }

  // Terminal text and provider text are saved as their own artifacts, not inlined into the JSON.
  function stripSnapshot(snapshot) {
    return {
      ...snapshot,
      terminal: undefined,
      lineSets: undefined,
      providerFiles: Object.fromEntries(Object.entries(snapshot.providerFiles)
        .map(([id, value]) => [id, { present: value.present, bytes: value.bytes }])),
    };
  }

  async function writeSnapshotArtifacts(page, testInfo, label, sessions, snapshot) {
    for (const session of sessions) {
      const file = testInfo.outputPath(`ownership-${label}-${session.marker}.terminal.txt`);
      fs.writeFileSync(file, snapshot.terminal[session.sid] || '');
      await testInfo.attach(`ownership-${label}-${session.marker}.terminal.txt`, { path: file, contentType: 'text/plain' });
    }
    const shot = testInfo.outputPath(`ownership-${label}-desktop.png`);
    await page.screenshot({ path: shot });
    await testInfo.attach(`ownership-${label}-desktop.png`, { path: shot, contentType: 'image/png' });
  }

  // Invariants 9/10/11 need the AUTHORITATIVE store. `settings` is a BASE table, but startup_tasks /
  // agent_sessions / coding_session_model_state / coding_session_launch_generations /
  // session_model_intent are CORE and session_diagnostics is TELEMETRY, so each domain's file is
  // resolved from the BASE settings' OWN flip flag for THAT domain -- never assumed from a sibling's
  // existence. Accepted states are exactly `absent` (pre-flip), `"pre-flip"` and `"flipped"`;
  // anything else throws, and a flipped domain whose sibling is missing throws too. Read-only
  // throughout: no db.initDb, no journal-mode change, no raw WAL copy.
  function readDomain(table, fn) {
    const info = getServerInfo();
    const base = path.join(info.dataDir, 'task-manager.db');
    const flipKey = `domain_routing_flip:${domainForTable(table)}`;
    let flipState = 'absent';
    const baseDb = new Database(base, { readonly: true, fileMustExist: true });
    try {
      const row = baseDb.prepare('SELECT value FROM settings WHERE key = ?').get(flipKey);
      if (row) {
        let parsed;
        try { parsed = JSON.parse(row.value); } catch { throw new Error(`Model store: ${flipKey} is not valid JSON`); }
        if (parsed !== 'flipped' && parsed !== 'pre-flip') throw new Error(`Model store: ${flipKey} has unknown state ${JSON.stringify(parsed)}`);
        flipState = parsed;
      }
    } finally { baseDb.close(); }
    const flipped = flipState === 'flipped';
    const file = resolveTableDbPath(table, base, { splitEnabled: true, flipped });
    if (!fs.existsSync(file)) {
      throw new Error(`Model store: ${table} resolves to ${path.basename(file)} (flip=${flipState}) which does not exist`);
    }
    const db = new Database(file, { readonly: true, fileMustExist: true });
    try { return { file: path.basename(file), flipState, value: fn(db) }; } finally { db.close(); }
  }

  function readStoreInvariants(ids) {
    const ph = ids.map(() => '?').join(',');
    const core = readDomain('coding_session_model_state', (db) => ({
      startupTasks: db.prepare(`SELECT ctm_session_id AS id, label, cmd, args, cwd FROM startup_tasks WHERE ctm_session_id IN (${ph})`).all(...ids),
      agentSessions: db.prepare(`SELECT ctm_session_id, agent_session_id, provider, provider_resume_id, jsonl_path FROM agent_sessions WHERE ctm_session_id IN (${ph})`).all(...ids),
      modelState: db.prepare(`SELECT ctm_session_id, agent_type, provider_session_id, process_generation, revision, selection_json, resolved_json, completed_turn_json FROM coding_session_model_state WHERE ctm_session_id IN (${ph})`).all(...ids),
      floors: db.prepare(`SELECT ctm_session_id, generation, retired_through_generation, last_reserved_generation FROM coding_session_launch_generations WHERE ctm_session_id IN (${ph})`).all(...ids),
      intents: db.prepare(`SELECT * FROM session_model_intent WHERE ctm_session_id IN (${ph})`).all(...ids),
    }));
    const telemetry = readDomain('session_diagnostics', (db) => ({
      switchRows: db.prepare(`SELECT id, session_id, event, details_json, created_at FROM session_diagnostics WHERE session_id IN (${ph}) AND event = 'model-switch' ORDER BY id ASC`).all(...ids),
    }));
    return {
      coreFile: core.file, coreFlip: core.flipState,
      telemetryFile: telemetry.file, telemetryFlip: telemetry.flipState,
      ...core.value, ...telemetry.value,
    };
  }

  function launchFloor(sessionId) {
    return readStoreInvariants([sessionId]).floors.find((row) => row.ctm_session_id === sessionId) || null;
  }

  // The APPROVED model intent, parsed out of its `session_model_intent` row (`intent_json` is the
  // validated intent DTO -- lib/session-model-intent-contract.js INTENT_KEYS). This is the durable
  // APPROVAL, a different authority from `model_state`'s evidence slots: the intent says what a person
  // approved, while `selection`/`resolved`/`lastCompletedTurn` say what the provider itself reported.
  function intentFor(intents, sessionId) {
    const row = intents.find((candidate) => candidate.ctm_session_id === sessionId);
    expect(row, `a durable approved intent row exists for ${sessionId}`).toBeTruthy();
    return JSON.parse(row.intent_json);
  }

  // The lead-model PIN row and the `lead-model-pin-backfill` diagnostic,
  // read through the SAME flip-aware domain resolver as readStoreInvariants. A SIBLING reader rather
  // than a wider shared query set, so the eleven-invariant artifacts keep exactly the shape they had.
  // `session_lead_model` is a CORE table (lib/db-domain-tables.js:57) and `session_diagnostics` is
  // TELEMETRY (ibid.:212), so each resolves from its own domain's flip flag, never a sibling's.
  function readPinAndBackfill(sessionId) {
    const core = readDomain('session_lead_model', (db) => ({
      pin: db.prepare('SELECT ctm_session_id, agent, model, source, evidence_id, process_generation, updated_at '
        + 'FROM session_lead_model WHERE ctm_session_id = ?').get(sessionId) || null,
    }));
    const telemetry = readDomain('session_diagnostics', (db) => ({
      backfill: db.prepare("SELECT id, session_id, event, details_json, created_at FROM session_diagnostics "
        + "WHERE session_id = ? AND event = 'lead-model-pin-backfill' ORDER BY id ASC").all(sessionId),
    }));
    return {
      coreFile: core.file, telemetryFile: telemetry.file, flip: { core: core.flipState, telemetry: telemetry.flipState },
      pin: core.value.pin,
      // The store always writes JSON (db.js:5509 `details_json TEXT NOT NULL DEFAULT '{}'`).
      backfill: telemetry.value.backfill.map((row) => ({ ...row, details: JSON.parse(row.details_json || '{}') })),
    };
  }

  // The `--model <value>` (or `--model=<value>`) the fixture's own redacted argv projection kept
  // (KEEP_VALUE_FLAGS, `sanitizeArgv` in tests/fixtures/resume-agents/claude). Returns null when the spawn
  // carried no model flag at all — a pin that did NOT reach argv must be distinguishable from one
  // that reached it with a wrong value.
  function modelPinFromArgv(argv) {
    const list = Array.isArray(argv) ? argv : [];
    for (let index = 0; index < list.length; index += 1) {
      const token = String(list[index]);
      if (token === '--model' || token === '-m') return index + 1 < list.length ? String(list[index + 1]) : null;
      if (token.startsWith('--model=')) return token.slice('--model='.length);
      if (token.startsWith('-m=')) return token.slice('-m='.length);
    }
    return null;
  }

  // One receipt per PHYSICAL lifetime (`${marker}.gen${generation}.pid${pid}.json`, the fixture's own
  // `receiptPath`), so the row naming a DIFFERENT pid is the launch
  // that replaced the first one — a stronger statement than the filename sort, which compares
  // `gen9` against `gen10` as text.
  function respawnReceiptFor(marker, firstPid) {
    const rows = receiptsFor(marker).filter((row) => row.body.pid !== firstPid);
    expect(rows, `exactly one respawned lifetime for ${marker}`).toHaveLength(1);
    return rows[0].body;
  }

  // BASE settings are read through the real HTTP API; a missing key comes back as null, never invented.
  async function baseSetting(key) {
    const { port } = getServerInfo();
    const response = await fetch(`http://127.0.0.1:${port}/api/settings?key=${encodeURIComponent(key)}`);
    expect(response.ok, `GET /api/settings?key=${key}`).toBe(true);
    const body = await response.json();
    return body?.value ?? null;
  }

  // The REAL phone flow (existing spec:425-437): phone viewport, the session row for the INTENDED
  // session, the details toggle, then the model control. A missing row/toggle FAILS; nothing is
  // fabricated and no model-state frame is injected.
  async function openPhoneDetail(page, sessionId) {
    const previous = page.viewportSize();
    await page.setViewportSize({ width: 393, height: 852 });
    await page.goto(new URL('/m/', page.url()).toString());
    const row = page.locator(`[data-open-session="${sessionId}"]`).first();
    await expect(row, `a phone session row for ${sessionId}`).toBeVisible();
    await row.click();
    const toggle = page.locator('#detail-meta-toggle');
    await expect(toggle, 'the phone detail metadata toggle').toBeVisible();
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const control = page.locator('#detail-model-control');
    await expect(control, 'the intended phone detail renders its model control').toBeVisible();
    const chip = control.locator('.model-switch-chip');
    await expect(chip, 'the phone detail chip belongs to the intended session').toHaveCount(1);
    return { chip, control, previousViewport: previous };
  }

  async function restoreViewport(page, previous) {
    if (previous) await page.setViewportSize(previous);
  }

  // Poll the REAL canonical facts after a fixture acknowledgement: an ACK covers the evidence write
  // (or the bridge subprocess exit), NOT the asynchronous collector/publication, so switch/served
  // assertions poll the canonical owner/state/receipt instead of reading once or sleeping.
  async function pollCanonical(page, sessionId, predicate, message, timeout = 30_000) {
    let last = null;
    try {
      await expect.poll(async () => {
        last = await page.evaluate((sid) => {
          const meta = window._ctmState?.sessions?.get(sid)?.meta || {};
          return {
            owner: meta.model_owner || null,
            observationHealth: meta.model_observation_health || null,
            modelState: meta.model_state || null,
            switchEvent: meta.model_switch_event || null,
          };
        }, sessionId);
        return predicate(last);
      }, { message, timeout }).toBe(true);
    } catch (error) {
      // The poll timeout alone does not say WHICH canonical fact was wrong; name it.
      error.message += `\nlast canonical facts: ${JSON.stringify(last)}`;
      throw error;
    }
    return last;
  }

  // ── Scenario 1 ────────────────────────────────────────────────────────────────
  // Two distinct synthetic sessions, each with its own provider UUID, marker, real allocated
  // generation/PID and receipt; the launch argv is what the fixture agrees with (never a CTM tab
  // UUID guess), and each session's own markers appear only in its own tab.
  test('two real fixture sessions own the provider thread their launch actually resumed', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    const alpha = await createFixtureSession(page, { thread: crypto.randomUUID(), marker: `OWNA${crypto.randomUUID().slice(0, 6)}`, initial: 'claude-sonnet-5-1' });
    const beta = await createFixtureSession(page, { thread: crypto.randomUUID(), marker: `OWNB${crypto.randomUUID().slice(0, 6)}`, initial: 'claude-sonnet-5-1' });
    expect(alpha.thread).not.toBe(beta.thread);

    for (const session of [alpha, beta]) {
      const rows = receiptsFor(session.marker);
      expect(rows.length, `${session.marker} has exactly one receipt for this lifetime`).toBe(1);
      const receipt = rows[0].body;
      assertWhitelistedReceipt(receipt);
      expect(receipt.providerThreadId).toBe(session.thread);
      expect(receipt.resumedArgvThread).toBe(session.thread);
      expect(receipt.ctmSessionId).toBe(session.sid);
      expect(receipt.initialEvidence).toBe('written');
      // The redacted argv projection keeps the semantic flags and the resume thread...
      expect(receipt.argv).toContain('--resume');
      expect(receipt.argv).toContain(session.thread);
      // ...and never dumps opaque operands (MCP/settings payloads, paths, tokens).
      expect(receipt.argv.join(' ')).not.toMatch(/[A-Za-z0-9+/]{24,}/);
      // The validated execution recipe BINDS the process to this session/thread/generation.
      expect(receipt.modelExecutionRecipe).toMatchObject({
        ctmSessionId: session.sid, providerThreadId: session.thread,
        processGeneration: receipt.processGeneration, routeId: null,
      });
    }

    // One qualified observation of the eleven invariants (dimensions 1-4 are recorded; the
    // substantive owner/DB/receipt/provider-file/parser checks are all evaluated).
    const snapshot = await captureSnapshot(page, testInfo, 'scenario-1', [alpha, beta]);
    await assertInvariantsPreserved(page, testInfo, snapshot, snapshot, [alpha, beta]);
    await writeSnapshotArtifacts(page, testInfo, 'scenario-1', [alpha, beta], snapshot);
    for (const session of [alpha, beta]) {
      const other = session === alpha ? beta : alpha;
      expect(snapshot.terminal[session.sid], 'a tab never shows its sibling session markers')
        .not.toContain(`${other.marker}:TURN-1`);
    }
    expect(leadModelPosts).toHaveLength(0);
  });

  // ── Scenario 1b ───────────────────────────────────────────────────────────────
  // The restart-time seam: an abrupt restart (which stops only the CTM/fake-Memda groups, so a
  // session HOST survives and is adopted) with `beforeSpawn` seeding HISTORICAL observed model state
  // into the CLOSED temporary database -- a timestamp-scale generation H on the SAME actual provider
  // thread. The surviving host is adopted; its receipt must show the SAME real PID/generation/thread,
  // the CURRENT fixture model must own the display positively (desktop AND the real phone detail),
  // the retained durable floor must reflect H, an old-generation replay through the REAL bridge must
  // not reclaim the session, and a genuine park/revive must allocate strictly ABOVE the retained
  // floor. Every temporary SQLite handle is closed in `finally` before the callback returns.
  test('an abrupt restart adopts the surviving host after a closed historical seed, rejects an old-generation replay, and revives above the retained floor', async ({ page }, testInfo) => {
    test.setTimeout(300_000);
    const session = await createFixtureSession(page, { thread: crypto.randomUUID(), marker: `OWNH${crypto.randomUUID().slice(0, 6)}`, initial: 'claude-sonnet-5-1' });
    const currentModel = session.initial;
    const before = await captureSnapshot(page, testInfo, 'scenario-1b-before', [session]);
    await writeSnapshotArtifacts(page, testInfo, 'scenario-1b-before', [session], before);
    const adoptedReceipt = receiptsFor(session.marker)[0].body;
    const adoptedPid = adoptedReceipt.pid;
    const adoptedGeneration = adoptedReceipt.processGeneration;
    const intentBefore = before.store.intents;
    const switchRowsBefore = before.store.switchRows.length;

    // A closed historical fact on the SAME thread: timestamp-scale generation, `db:restore` source,
    // concrete selection. Its `observedAtMs` is older than the fixture's own current evidence, so
    // the surviving host's own evidence must win the headline.
    const historicalGeneration = Date.now();
    const historicalFact = {
      value: 'claude-sol-9-9', providerId: null, selectionKind: 'concrete',
      source: 'db:restore', observedAtMs: 1, sourceRevision: null, effort: null,
    };
    const seedReport = {};
    await restartServer({
      abrupt: true,
      env: evidenceEnv,
      beforeSpawn: (dataDir) => {
        const base = path.join(dataDir, 'task-manager.db');
        let baseDb = null;
        let coreDb = null;
        try {
          baseDb = new Database(base, { readonly: true, fileMustExist: true });
          // STRICT flip reading: absent => pre-flip (base); '"pre-flip"' => base; '"flipped"' =>
          // sibling; anything else THROWS. A malformed/unknown state is never silently treated as
          // pre-flip, which could otherwise write the seed into the wrong file.
          const routeRow = baseDb.prepare('SELECT value FROM settings WHERE key = ?').get('domain_routing_flip:core');
          let flipState = 'absent';
          if (routeRow) {
            let parsed;
            try { parsed = JSON.parse(routeRow.value); } catch { throw new Error('Model seed: domain_routing_flip:core is not valid JSON'); }
            if (parsed !== 'flipped' && parsed !== 'pre-flip') throw new Error(`Model seed: unknown core flip state ${JSON.stringify(parsed)}`);
            flipState = parsed;
          }
          const flipped = flipState === 'flipped';
          let corePath = resolveTableDbPath('coding_session_model_state', base, { splitEnabled: true, flipped });
          if (!fs.existsSync(corePath)) throw new Error(`Model seed: core resolves to ${path.basename(corePath)} (flip=${flipState}) which is missing`);
          seedReport.flipState = flipState;
          coreDb = new Database(corePath, { fileMustExist: true });
          coreDb.pragma('busy_timeout = 5000');
          const columns = new Set(coreDb.prepare('PRAGMA table_info(coding_session_model_state)').all().map((row) => row.name));
          for (const required of ['ctm_session_id', 'agent_type', 'provider_session_id', 'process_generation',
            'revision', 'selection_json', 'resolved_json', 'completed_turn_json']) {
            if (!columns.has(required)) throw new Error(`Model seed: coding_session_model_state is missing ${required}`);
          }
          if (!coreDb.prepare('SELECT id FROM ctm_sessions WHERE id = ?').get(session.sid)) {
            throw new Error(`Model seed: no ctm_sessions row for ${session.sid}`);
          }
          seedReport.coreFile = path.basename(corePath);
          seedReport.before = coreDb.prepare('SELECT * FROM coding_session_model_state WHERE ctm_session_id = ?').get(session.sid) || null;
          seedReport.countersBefore = coreDb.prepare('SELECT * FROM coding_session_launch_generations WHERE ctm_session_id = ?').get(session.sid) || null;
          seedReport.intentBefore = coreDb.prepare('SELECT * FROM session_model_intent WHERE ctm_session_id = ?').get(session.sid) || null;
          // Observed model state ONLY: never an approved intent, never a launch counter.
          coreDb.prepare(`INSERT INTO coding_session_model_state
              (ctm_session_id, agent_type, provider_session_id, process_generation, revision, selection_json, resolved_json, completed_turn_json)
            VALUES (?, 'claude', ?, ?, 3, ?, NULL, NULL)
            ON CONFLICT(ctm_session_id) DO UPDATE SET
              process_generation = excluded.process_generation,
              revision = excluded.revision,
              selection_json = excluded.selection_json`).run(session.sid, session.thread, historicalGeneration, JSON.stringify(historicalFact));
          seedReport.after = coreDb.prepare('SELECT * FROM coding_session_model_state WHERE ctm_session_id = ?').get(session.sid);
          // The launch-counter relational invariants must survive the seed untouched.
          seedReport.countersAfter = coreDb.prepare('SELECT * FROM coding_session_launch_generations WHERE ctm_session_id = ?').get(session.sid) || null;
          seedReport.intentAfter = coreDb.prepare('SELECT * FROM session_model_intent WHERE ctm_session_id = ?').get(session.sid) || null;
        } finally {
          try { coreDb?.close(); } catch { /* expected: already closed */ }
          try { baseDb?.close(); } catch { /* expected: already closed */ }
        }
      },
    });
    // The seed really landed in the closed temporary database (never a claim from the callback alone).
    expect(seedReport.after?.process_generation).toBe(historicalGeneration);
    expect(JSON.parse(seedReport.after.selection_json).value).toBe('claude-sol-9-9');
    expect(seedReport.countersAfter).toEqual(seedReport.countersBefore);
    expect(seedReport.intentAfter).toEqual(seedReport.intentBefore);
    const seedFile = testInfo.outputPath('scenario-1b-historical-seed.json');
    fs.writeFileSync(seedFile, JSON.stringify(seedReport, null, 2));
    await testInfo.attach('scenario-1b-historical-seed.json', { path: seedFile, contentType: 'application/json' });

    await openCTM(page);
    // Adoption, not a respawn: the SAME physical fixture lifetime is still the live provider for
    // this session, so there is still exactly one receipt -- with the same real PID and generation.
    const afterReceipts = receiptsFor(session.marker);
    expect(afterReceipts, 'a surviving host was adopted, not replaced').toHaveLength(1);
    expect(afterReceipts[0].body.pid).toBe(adoptedPid);
    expect(afterReceipts[0].body.processGeneration).toBe(adoptedGeneration);
    expect(afterReceipts[0].body.providerThreadId).toBe(session.thread);

    // POSITIVE current-evidence assertion (not merely "not the old string"): the canonical owner, the
    // committed selection and a `current` observation health must all name this fixture's own model.
    const committed = await pollCanonical(page, session.sid,
      (facts) => facts.modelState?.selection?.value === currentModel
        && facts.owner?.providerSessionId === session.thread
        && facts.owner?.processGeneration === adoptedGeneration
        && facts.observationHealth?.status === 'current',
      `the adopted host commits its own current model (${currentModel}) with current health`);
    expect(committed.modelState.selection.value).toBe(currentModel);
    expect(committed.modelState.providerSessionId).toBe(session.thread);
    expect(committed.modelState.processGeneration).toBe(adoptedGeneration);
    expect(committed.modelState.selection.source).not.toBe('db:restore');
    expect(committed.owner).toMatchObject({
      ctmSessionId: session.sid, agentType: 'claude', providerSessionId: session.thread, processGeneration: adoptedGeneration,
    });

    const desktopHeadline = await page.locator(`.model-switch-chip[data-session-id="${session.sid}"] .model-chip-lead`).innerText();
    expect(desktopHeadline.toLowerCase()).toContain(currentModel.replace(/^claude-/, '').split('-')[0]);
    expect(desktopHeadline).not.toContain('claude-sol-9-9');
    const phone = await openPhoneDetail(page, session.sid);
    // Opening the detail proves visibility; its asynchronous model projection must also arrive.
    await expect(phone.chip.locator('.model-chip-lead')).toContainText(/Sonnet/i);
    // The phone reads the materialized standup snapshot (stale-while-revalidate, refreshed 1.5 s after
    // a change), so it converges on the committed model rather than matching on its first frame.
    const phoneLead = phone.chip.locator('.model-chip-lead');
    await expect(phoneLead).toContainText(new RegExp(currentModel.replace(/^claude-/, '').split('-')[0], 'i'));
    await expect(phoneLead).not.toContainText('claude-sol-9-9');
    const phoneShot = testInfo.outputPath('scenario-1b-phone.png');
    await page.screenshot({ path: phoneShot });
    await testInfo.attach('scenario-1b-phone.png', { path: phoneShot, contentType: 'image/png' });
    await restoreViewport(page, phone.previousViewport);
    // The phone check navigated this page to /m/; return to the desktop surface before driving the
    // fixture's terminal protocol again.
    await openCTM(page);
    await switchTab(page, session.sid);

    // The retained durable floor reflects the replaced historical generation, and its relational
    // constraints still hold.
    const floor = launchFloor(session.sid);
    expect(floor, 'a durable launch-generation row exists').not.toBeNull();
    expect(floor.generation).toBeGreaterThanOrEqual(historicalGeneration);
    expect(floor.retired_through_generation).toBeGreaterThanOrEqual(historicalGeneration);
    expect(floor.last_reserved_generation).toBeLessThanOrEqual(floor.generation);
    const adoptionFile = testInfo.outputPath('scenario-1b-floor.json');
    fs.writeFileSync(adoptionFile, JSON.stringify({ floor, adoptedGeneration, historicalGeneration, owner: committed.owner }, null, 2));
    await testInfo.attach('scenario-1b-floor.json', { path: adoptionFile, contentType: 'application/json' });

    // ── Old-generation replay through the REAL bridge ──────────────────────────────────────────
    // The replay process inherits this genuine fixture's CTM id/provider thread/port/auth and only
    // overrides CTM_MODEL_PROCESS_GENERATION with the retired historical H. It must NOT reclaim the
    // session. A generic hook HTTP 200 is not acceptance, so the proof is that the durable owner,
    // state and switch audit are unchanged -- plus a subsequent CURRENT-generation cause that IS
    // accepted (the real ingress/progress fence).
    const stateBeforeReplay = readStoreInvariants([session.sid]).modelState[0];
    const replayModel = 'claude-haiku-4-4-stale';
    await sendInput(page, `CTM_MODEL_EVENT ${JSON.stringify({
      seq: 90, kind: 'switch', model: replayModel, effort: null, source: 'resume',
      requestedModel: replayModel, outcome: null, replayGeneration: historicalGeneration,
    })}\n`);
    // The ACK only proves the bridge subprocess exited; the fence below is the real proof.
    await waitForTerminalOutput(page, `MODEL_ACK:${session.marker}:90`, { sessionId: session.sid });
    await sendInput(page, `CTM_MODEL_EVENT ${JSON.stringify({
      seq: 91, kind: 'switch', model: 'claude-opus-5-1', effort: 'high', source: 'resume',
      requestedModel: null, outcome: null,
    })}\n`);
    await waitForTerminalOutput(page, `MODEL_ACK:${session.marker}:91`, { sessionId: session.sid });
    const fenced = await pollCanonical(page, session.sid,
      (facts) => facts.switchEvent?.toModel === 'claude-opus-5-1',
      'the current-generation switch cause is accepted by the real ingress');
    expect(fenced.owner.processGeneration).toBe(adoptedGeneration);
    expect(fenced.switchEvent.providerSource).toBe('resume');
    expect(fenced.switchEvent.requestedModel).toBeNull();
    const telemetryAfter = readStoreInvariants([session.sid]).switchRows;
    const staleRows = telemetryAfter.filter((row) => String(row.details_json).includes(replayModel));
    expect(staleRows, 'the retired generation never became a canonical switch row').toHaveLength(0);
    const stateAfterReplay = readStoreInvariants([session.sid]).modelState[0];
    expect(stateAfterReplay.process_generation, 'the replay did not move the durable generation').toBe(stateBeforeReplay.process_generation);
    expect(stateAfterReplay.provider_session_id).toBe(session.thread);
    expect(String(stateAfterReplay.selection_json)).not.toContain(replayModel);
    expect(readStoreInvariants([session.sid]).intents).toEqual(intentBefore);
    expect(readStoreInvariants([session.sid]).switchRows.length).toBeGreaterThanOrEqual(switchRowsBefore);

    // ── Real park, then real revive: a genuinely NEW lifetime above the retained floor ──────────
    const floorBeforeRevive = launchFloor(session.sid);
    // A real provider ends its turn with the Stop hook; without it the lifecycle keeps the session
    // `running`, and an adopted session also holds a transient `restore` protection (retryAt). Same
    // completion + transient-refusal poll as resume-narration.spec.js; any other protection fails.
    const stopResp = await page.request.post(`${getBaseURL()}/hook/claude/stop`, { data: { ctm_id: session.sid, hook_event_name: 'Stop' } });
    expect(stopResp.ok(), `fake Claude completion hook failed: ${stopResp.status()}`).toBeTruthy();
    let parked = null;
    await expect.poll(async () => {
      parked = await page.evaluate(async ({ sid }) => {
        const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}/park`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: 'manual' }),
        });
        let body = null; try { body = await res.json(); } catch { body = null; }
        return { status: res.status, body };
      }, { sid: session.sid });
      if (parked.status === 200) return true;
      const protections = Array.isArray(parked.body?.protections) ? parked.body.protections : [];
      if (parked.status === 409 && protections.length && protections.every((reason) => reason === 'restore' || reason === 'running')) return false;
      throw new Error(`manual park refused: ${parked.status} ${JSON.stringify(parked.body)}`);
    }, { timeout: 0, message: 'the adopted session completes its turn and parks' }).toBe(true);
    expect(parked.status, JSON.stringify(parked.body)).toBe(200);
    expect(parked.body?.ok, JSON.stringify(parked.body)).toBe(true);
    expect(parked.body?.alreadyParked, 'a NEW park, not an already-parked session').not.toBe(true);
    expect(parked.body?.parkedAt, 'the park names its own time').toBeTruthy();

    const revived = await page.evaluate(async ({ sid }) => {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}/revive`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ start: true }),
      });
      let body = null; try { body = await res.json(); } catch { body = null; }
      return { status: res.status, body };
    }, { sid: session.sid });
    expect(revived.status, JSON.stringify(revived.body)).toBe(200);
    expect(revived.body?.ok, JSON.stringify(revived.body)).toBe(true);
    expect(revived.body?.alreadyLive, 'a real revive, not an already-live session').not.toBe(true);
    expect(revived.body?.started).toBe(true);

    await openCTM(page);
    await expect.poll(() => receiptsFor(session.marker).length, {
      message: 'the revived lifetime writes its own receipt', timeout: 0,
    }).toBe(2);
    const revivedReceipt = receiptsFor(session.marker).find((row) => row.body.pid !== adoptedPid).body;
    assertWhitelistedReceipt(revivedReceipt);
    expect(revivedReceipt.providerThreadId, 'the same logical provider thread').toBe(session.thread);
    expect(revivedReceipt.processGeneration, 'a genuinely NEW generation above the retained floor')
      .toBeGreaterThan(floorBeforeRevive.generation);
    expect(revivedReceipt.argv).toContain(session.thread);
    expect(revivedReceipt.argv.some((arg) => arg === '--model' || arg.startsWith('--model='))).toBe(false);
    const revivedFile = testInfo.outputPath('scenario-1b-revive.json');
    fs.writeFileSync(revivedFile, JSON.stringify({
      floorBeforeRevive, adopted: { pid: adoptedPid, generation: adoptedGeneration },
      revived: { pid: revivedReceipt.pid, generation: revivedReceipt.processGeneration }, parked: parked.body, revivedMeta: revived.body,
    }, null, 2));
    await testInfo.attach('scenario-1b-revive.json', { path: revivedFile, contentType: 'application/json' });

    const afterSnapshot = await captureSnapshot(page, testInfo, 'scenario-1b-after', [session]);
    await writeSnapshotArtifacts(page, testInfo, 'scenario-1b-after', [session], afterSnapshot);
    // The logical session, its tab and its identity survived the whole park/revive lifetime change.
    expect(afterSnapshot.dom.ids).toContain(session.sid);
    expect(afterSnapshot.terminal[session.sid]).toContain(`${session.marker}:TURN-1`);
  });

  // ── Scenario 2 ────────────────────────────────────────────────────────────────
  // A real Codex rollout for the session's own thread plus a real DECOY rollout for a different
  // thread: the reader is bound to the exact session_meta id, so the decoy's model must never reach
  // the headline.
  //
  // The RETAINED old owner/thread case: the surviving provider owns the
  // CURRENT thread, while a closed historical seed records an OLD owner row (DeepSeek) and the old
  // `agent_sessions` provider row is retained. Adoption must not project the old owner; the old rows
  // must still exist afterwards; and tab recreation / reload / the real phone detail must all show
  // the current model, never the resurrected old one.
  test('a foreign Codex thread rollout never wins the displayed headline', async ({ page }, testInfo) => {
    test.setTimeout(180_000);
    const decoy = crypto.randomUUID();
    const session = await createFixtureSession(page, {
      agent: 'codex', thread: crypto.randomUUID(), marker: `OWNC${crypto.randomUUID().slice(0, 6)}`,
      initial: 'gpt-5.6-terra', extraControl: { codexDecoy: decoy },
    });
    const rows = receiptsFor(session.marker);
    expect(rows.length).toBe(1);
    const receipt = rows[0].body;
    assertWhitelistedReceipt(receipt);
    expect(receipt.providerThreadId).toBe(session.thread);
    expect(receipt.codexStateDb).toBe('written');
    const decoyFile = receipt.providerFiles.find((file) => file.endsWith('.jsonl') && file.includes(decoy));
    expect(decoyFile, 'the foreign-thread decoy rollout was written').toBeTruthy();
    expect(fs.readFileSync(decoyFile, 'utf8')).toContain(`${session.marker}-DECOY-MODEL`);
    const currentModel = session.initial;
    await pollCanonical(page, session.sid,
      (facts) => facts.modelState?.selection?.value === currentModel && facts.owner?.providerSessionId === session.thread,
      'the current thread owns the committed selection');
    const decoyFileText = fs.readFileSync(decoyFile, 'utf8');
    // `not.toContain(session.marker)` cannot hold here: the decoy's own model name is deliberately
    // `<marker>-DECOY-MODEL` (asserted above, written by tests/fixtures/resume-agents/claude:499), and
    // the fixture's synthetic cwd also carries the marker. What "the decoy is a DIFFERENT thread" means
    // is its session_meta identity (the reader is bound to that id): never this session's own thread.
    const decoyHead = JSON.parse(decoyFileText.split('\n')[0]);
    expect(decoyHead.type).toBe('session_meta');
    expect(decoyHead.payload.id).toBe(decoy);
    expect(decoyHead.payload.id).not.toBe(session.thread);
    expect(decoyFileText).not.toContain(`${session.marker}:TURN-`);
    const headline = await page.locator(`.model-switch-chip[data-session-id="${session.sid}"] .model-chip-lead`).innerText();
    expect(headline.toLowerCase()).toContain('terra');
    expect(headline).not.toContain('DECOY-MODEL');
    await testInfo.attach('scenario-2-decoy-rollout.jsonl', { path: decoyFile, contentType: 'application/x-ndjson' });
    const shot = testInfo.outputPath('scenario-2-desktop.png');
    await page.screenshot({ path: shot });
    await testInfo.attach('scenario-2-desktop.png', { path: shot, contentType: 'image/png' });
  });

  // ── Scenario 2b ───────────────────────────────────────────────────────────────
  // Retained OLD owner/thread versus the CURRENT one. Real current fixture thread + closed historical
  // wrong-owner seed (old provider session id + a retained old `agent_sessions` provider row), then a
  // REAL restart. The current canonical thread must match the actual receipt/provider JSONL, the old
  // rows must still be queryable, and every surface (tab recreation, reload, phone) must show the
  // current model -- the old owner must never be resurrected.
  test('a retired provider owner row is retained but never becomes the current headline', async ({ page }, testInfo) => {
    test.setTimeout(300_000);
    const session = await createFixtureSession(page, { thread: crypto.randomUUID(), marker: `OWND${crypto.randomUUID().slice(0, 6)}`, initial: 'claude-sonnet-5-1' });
    const currentModel = session.initial;
    const oldThread = crypto.randomUUID();
    const oldModel = 'deepseek-v3-2';
    const seed = {};
    await restartServer({
      abrupt: true,
      env: evidenceEnv,
      beforeSpawn: (dataDir) => {
        const base = path.join(dataDir, 'task-manager.db');
        let baseDb = null;
        let coreDb = null;
        try {
          baseDb = new Database(base, { readonly: true, fileMustExist: true });
          const routeRow = baseDb.prepare('SELECT value FROM settings WHERE key = ?').get('domain_routing_flip:core');
          let flipState = 'absent';
          if (routeRow) {
            const parsed = JSON.parse(routeRow.value);
            if (parsed !== 'flipped' && parsed !== 'pre-flip') throw new Error(`Model seed: unknown core flip state ${JSON.stringify(parsed)}`);
            flipState = parsed;
          }
          let corePath = resolveTableDbPath('coding_session_model_state', base, { splitEnabled: true, flipped: flipState === 'flipped' });
          if (!fs.existsSync(corePath)) throw new Error(`Model seed: core resolves to ${path.basename(corePath)} (flip=${flipState}) which is missing`);
          coreDb = new Database(corePath, { fileMustExist: true });
          coreDb.pragma('busy_timeout = 5000');
          // The OLD provider owner row is RETAINED (a real deployment keeps it), and the historical
          // observed state points at that old thread.
          coreDb.prepare(`INSERT OR IGNORE INTO agent_sessions (agent_session_id, ctm_session_id, provider, model_selected, jsonl_path)
            VALUES (?, ?, 'claude', ?, '')`).run(oldThread, session.sid, oldModel);
          coreDb.prepare(`INSERT INTO coding_session_model_state
              (ctm_session_id, agent_type, provider_session_id, process_generation, revision, selection_json, resolved_json, completed_turn_json)
            VALUES (?, 'claude', ?, 0, 2, ?, NULL, NULL)
            ON CONFLICT(ctm_session_id) DO UPDATE SET
              provider_session_id = excluded.provider_session_id,
              revision = excluded.revision,
              selection_json = excluded.selection_json`).run(session.sid, oldThread, JSON.stringify({
            value: oldModel, providerId: null, selectionKind: 'concrete', source: 'db:restore',
            observedAtMs: 1, sourceRevision: null, effort: null,
          }));
          seed.oldRow = coreDb.prepare('SELECT agent_session_id, provider FROM agent_sessions WHERE ctm_session_id = ? ORDER BY agent_session_id').all(session.sid);
          seed.stateAfterSeed = coreDb.prepare('SELECT provider_session_id, revision, selection_json FROM coding_session_model_state WHERE ctm_session_id = ?').get(session.sid);
        } finally {
          try { coreDb?.close(); } catch { /* expected: already closed */ }
          try { baseDb?.close(); } catch { /* expected: already closed */ }
        }
      },
    });
    expect(seed.stateAfterSeed.provider_session_id).toBe(oldThread);
    await openCTM(page);

    // The current thread wins the canonical owner; the old owner's model never becomes the headline.
    const committed = await pollCanonical(page, session.sid,
      (facts) => facts.owner?.providerSessionId === session.thread && facts.modelState?.providerSessionId === session.thread,
      'the current provider thread owns the session after adoption');
    expect(committed.modelState.selection?.value ?? null).not.toBe(oldModel);
    const store = readStoreInvariants([session.sid]);
    expect(store.modelState[0].provider_session_id).toBe(session.thread);
    expect(store.agentSessions.map((row) => row.agent_session_id)).toEqual(expect.arrayContaining([session.thread, oldThread]));
    const retainedFile = testInfo.outputPath('scenario-2b-retained-rows.json');
    fs.writeFileSync(retainedFile, JSON.stringify({ seed, modelState: store.modelState, agentSessions: store.agentSessions }, null, 2));
    await testInfo.attach('scenario-2b-retained-rows.json', { path: retainedFile, contentType: 'application/json' });

    // Non-destructive tab recreation (the existing test seam: real disposal + lazy stub + real click),
    // then a reload: neither may resurrect the old owner's model.
    const other = await createFixtureSession(page, { thread: crypto.randomUUID(), marker: `OWNE${crypto.randomUUID().slice(0, 6)}`, initial: 'claude-sonnet-5-1' });
    await page.evaluate((sessionId) => {
      const chipBefore = document.querySelector(`.model-switch-chip[data-session-id="${sessionId}"]`);
      if (chipBefore) chipBefore.dataset.preDisposal = 'stale';
      const s = window._ctmState.sessions.get(sessionId);
      const meta = s.meta;
      window._disposeSessionClientSurface(s);
      window._ctmState.sessions.delete(sessionId);
      window._createTerminalStub(sessionId);
      window._ctmState.sessions.get(sessionId).meta = meta;
    }, session.sid);
    await page.locator(`#tabbar .tab[data-session-id="${other.sid}"]`).click();
    await page.locator(`#tabbar .tab[data-session-id="${session.sid}"]`).click();
    const recreated = page.locator(`.model-switch-chip[data-session-id="${session.sid}"]`);
    await expect(recreated).toBeVisible();
    await expect(recreated).not.toHaveAttribute('data-pre-disposal', 'stale');
    await expect(recreated.locator('.model-chip-lead')).not.toContainText(oldModel);
    await page.reload();
    await openCTM(page);
    const reloadedHeadline = await page.locator(`.model-switch-chip[data-session-id="${session.sid}"] .model-chip-lead`).innerText();
    expect(reloadedHeadline.toLowerCase()).toContain(currentModel.replace(/^claude-/, '').split('-')[0]);
    expect(reloadedHeadline).not.toContain(oldModel);
    const phone = await openPhoneDetail(page, session.sid);
    const phoneHeadline = await phone.chip.locator('.model-chip-lead').innerText();
    expect(phoneHeadline.toLowerCase()).toContain(currentModel.replace(/^claude-/, '').split('-')[0]);
    expect(phoneHeadline).not.toContain(oldModel);
    const phoneShot = testInfo.outputPath('scenario-2b-phone.png');
    await page.screenshot({ path: phoneShot });
    await testInfo.attach('scenario-2b-phone.png', { path: phoneShot, contentType: 'image/png' });
    await restoreViewport(page, phone.previousViewport);
  });

  // ── Scenario 3 ────────────────────────────────────────────────────────────────
  // All FIVE native switch causes delivered through the ACTUAL bin/claude-hook.js bridge, including
  // the nullable variants: the persisted canonical cause keeps its provider source and its nullable
  // `requestedModel`, the native cause is evidence and NOT a user approval (approved intent is read
  // before/after and must be unchanged), and a served Fable turn never becomes the persistent
  // selection while the selected model stays distinct.
  test('a real switch through the actual Claude bridge records the cause and keeps selected distinct from served', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    const session = await createFixtureSession(page, { thread: crypto.randomUUID(), marker: `OWNS${crypto.randomUUID().slice(0, 6)}`, initial: 'claude-sonnet-5-1' });
    const intentBefore = readStoreInvariants([session.sid]).intents;
    // (source, requestedModel) pairs: the hook contract accepts an explicit null and a concrete value.
    const causes = [
      { source: 'command', requestedModel: 'claude-opus-5-1', model: 'claude-opus-5-1' },
      { source: 'picker', requestedModel: null, model: 'claude-sonnet-5-1' },
      { source: 'sdk', requestedModel: 'claude-haiku-5-5', model: 'claude-haiku-5-5' },
      { source: 'auto', requestedModel: null, model: 'claude-sonnet-5-1' },
      { source: 'resume', requestedModel: 'claude-opus-5-1', model: 'claude-opus-5-1' },
    ];
    const observed = [];
    for (let index = 0; index < causes.length; index += 1) {
      const cause = causes[index];
      const seq = index + 1;
      await sendInput(page, `CTM_MODEL_EVENT ${JSON.stringify({
        seq, kind: 'switch', model: cause.model, effort: 'high', source: cause.source,
        requestedModel: cause.requestedModel, outcome: null,
      })}\n`);
      // The acknowledgement is painted into the retained frame only after the REAL bridge child
      // exited, i.e. after the hook POST was made -- never on empty bridge stdout.
      await waitForTerminalOutput(page, `MODEL_ACK:${session.marker}:${seq}`, { sessionId: session.sid });
      const facts = await pollCanonical(page, session.sid,
        (value) => value.switchEvent?.providerSource === cause.source && String(value.switchEvent?.evidenceId || '').length > 0,
        `the canonical switch receipt records cause ${cause.source}`);
      expect(facts.switchEvent.requestedModel, `cause ${cause.source} keeps its nullable requested model`)
        .toBe(cause.requestedModel);
      expect(facts.switchEvent.toModel).toBe(cause.model);
      expect(facts.switchEvent.hook).toBe('PostModelSwitch');
      observed.push({ source: cause.source, requestedModel: facts.switchEvent.requestedModel, toModel: facts.switchEvent.toModel, evidenceId: facts.switchEvent.evidenceId });
    }
    const receipt = receiptsFor(session.marker)[0].body;
    expect(receipt.events).toHaveLength(causes.length);
    for (const event of receipt.events) expect(event.appliedDetail).toBe('bridge_exit_0');

    // A native cause is evidence, never an approval: the approved intent is read before and after and
    // must be UNCHANGED, and no CTM model change is posted by any of the five native causes.
    expect(readStoreInvariants([session.sid]).intents).toEqual(intentBefore);
    expect(leadModelPosts).toHaveLength(0);

    // A served Fable turn must not become the persistent selection.
    await sendInput(page, `CTM_MODEL_EVENT ${JSON.stringify({ seq: 90, kind: 'turn', model: 'claude-fable-5-1', effort: 'high', source: 'transcript:turn', requestedModel: null, outcome: 'completed' })}\n`);
    await waitForTerminalOutput(page, `MODEL_ACK:${session.marker}:90`, { sessionId: session.sid });
    const after = await pollCanonical(page, session.sid,
      (value) => value.modelState?.lastCompletedTurn?.value === 'claude-fable-5-1',
      'the served Fable turn is committed as the completed turn');
    expect(after.modelState.selection.value, 'the selected model stays distinct from the served turn').toBe('claude-opus-5-1');
    expect(after.modelState.resolved.value).toBe('claude-opus-5-1');
    expect(readStoreInvariants([session.sid]).intents).toEqual(intentBefore);
    expect(leadModelPosts).toHaveLength(0);
    const causesFile = testInfo.outputPath('scenario-3-causes.json');
    fs.writeFileSync(causesFile, JSON.stringify({ observed, intentBefore, events: receipt.events }, null, 2));
    await testInfo.attach('scenario-3-causes.json', { path: causesFile, contentType: 'application/json' });
    const shot = testInfo.outputPath('scenario-3-desktop.png');
    await page.screenshot({ path: shot });
    await testInfo.attach('scenario-3-desktop.png', { path: shot, contentType: 'image/png' });
    const htmlFile = testInfo.outputPath('scenario-3-chip.html');
    fs.writeFileSync(htmlFile, await page.locator(`.model-switch-chip[data-session-id="${session.sid}"]`).evaluate((node) => node.outerHTML));
    await testInfo.attach('scenario-3-chip.html', { path: htmlFile, contentType: 'text/html' });
  });

  // ── Scenario 4 (first half) ───────────────────────────────────────────────────
  // Both session hosts disabled on the FIRST and the SECOND server. A closed historical seed writes a
  // STALE Fable COMPATIBILITY `startup_tasks.model_id` on the actual existing row, and approved intent
  // is proven ABSENT (read-only) before and after. The real fresh child must resume the SAME native
  // UUID with a STRICTLY greater generation, an argv with no `--model`/`--model-id` pin, and truthful
  // current observations. The second half -- an actual unknown-origin launch-recipe conflict with a
  // real committed CTM action -- needs conditional-Apply/confirmation inputs this fixture does not drive, and is NOT
  // claimed here.
  test('a fresh respawn with both session hosts disabled resumes the same native UUID with no injected model pin', async ({ page }, testInfo) => {
    test.setTimeout(300_000);
    const hostsDisabled = { ...evidenceEnv, CTM_SESSION_HOST_PROCESS: '0', CTM_SESSION_HOST_POOL: '0' };
    await restartServer({ env: hostsDisabled });
    await openCTM(page);
    const session = await createFixtureSession(page, { thread: crypto.randomUUID(), marker: `OWNR${crypto.randomUUID().slice(0, 6)}`, initial: 'claude-sonnet-5-1' });
    const before = receiptsFor(session.marker);
    expect(before).toHaveLength(1);
    const firstPid = before[0].body.pid;
    const firstGeneration = before[0].body.processGeneration;
    // Argv before the seed: no model pin exists to begin with.
    expect(before[0].body.argv.some((arg) => arg === '--model' || arg.startsWith('--model='))).toBe(false);

    const seed = {};
    await restartServer({
      abrupt: true,
      env: hostsDisabled,
      beforeSpawn: (dataDir) => {
        const base = path.join(dataDir, 'task-manager.db');
        let baseDb = null;
        let coreDb = null;
        try {
          baseDb = new Database(base, { readonly: true, fileMustExist: true });
          const routeRow = baseDb.prepare('SELECT value FROM settings WHERE key = ?').get('domain_routing_flip:core');
          let flipState = 'absent';
          if (routeRow) {
            const parsed = JSON.parse(routeRow.value);
            if (parsed !== 'flipped' && parsed !== 'pre-flip') throw new Error(`Model seed: unknown core flip state ${JSON.stringify(parsed)}`);
            flipState = parsed;
          }
          let corePath = resolveTableDbPath('session_model_intent', base, { splitEnabled: true, flipped: flipState === 'flipped' });
          if (!fs.existsSync(corePath)) throw new Error(`Model seed: core resolves to ${path.basename(corePath)} (flip=${flipState}) which is missing`);
          coreDb = new Database(corePath, { fileMustExist: true });
          coreDb.pragma('busy_timeout = 5000');
          const task = coreDb.prepare('SELECT ctm_session_id, args, model_id FROM startup_tasks WHERE ctm_session_id = ?').get(session.sid);
          if (!task) throw new Error(`Model seed: no startup_tasks row for ${session.sid}`);
          seed.intentBefore = coreDb.prepare('SELECT * FROM session_model_intent WHERE ctm_session_id = ?').get(session.sid) || null;
          seed.taskBefore = task;
          // Stale COMPATIBILITY value only: the legacy startup-task model column, never an approved
          // intent and never a launch counter.
          coreDb.prepare('UPDATE startup_tasks SET model_id = ? WHERE ctm_session_id = ?').run('claude-fable-5-1', session.sid);
          seed.taskAfter = coreDb.prepare('SELECT ctm_session_id, args, model_id FROM startup_tasks WHERE ctm_session_id = ?').get(session.sid);
          seed.intentAfter = coreDb.prepare('SELECT * FROM session_model_intent WHERE ctm_session_id = ?').get(session.sid) || null;
        } finally {
          try { coreDb?.close(); } catch { /* expected: already closed */ }
          try { baseDb?.close(); } catch { /* expected: already closed */ }
        }
      },
    });
    // The stale compatibility value landed and approved intent is ABSENT (explicitly proven, not assumed).
    expect(seed.taskAfter.model_id).toBe('claude-fable-5-1');
    expect(seed.taskBefore.model_id ?? null).not.toBe('claude-fable-5-1');
    expect(seed.intentBefore).toBeNull();
    expect(seed.intentAfter).toBeNull();
    const seedFile = testInfo.outputPath('scenario-4-stale-compat-seed.json');
    fs.writeFileSync(seedFile, JSON.stringify(seed, null, 2));
    await testInfo.attach('scenario-4-stale-compat-seed.json', { path: seedFile, contentType: 'application/json' });

    // A deferred restore starts on activation. Enter the actual restored tab through its public URL.
    await openCTM(page, { hash: `session=${session.sid}` });
    await switchTab(page, session.sid);
    await waitForTerminalOutput(page, `MODEL_EVIDENCE_READY claude ${session.marker}`, { sessionId: session.sid });
    await expect.poll(() => receiptsFor(session.marker).length, {
      message: 'the respawned fixture wrote its own distinct receipt',
    }).toBe(2);

    const respawn = receiptsFor(session.marker).find((row) => row.body.pid !== firstPid).body;
    assertWhitelistedReceipt(respawn);
    expect(respawn.providerThreadId).toBe(session.thread);
    expect(respawn.ctmSessionId).toBe(session.sid);
    // A genuinely NEW lifetime: a real allocator increase, not merely >= the previous generation.
    expect(respawn.processGeneration).toBeGreaterThan(firstGeneration);
    expect(respawn.pid).not.toBe(firstPid);
    expect(respawn.argv).toContain(session.thread);
    // The stale Fable COMPATIBILITY value must never be injected as a launch pin.
    expect(respawn.argv.some((arg) => arg === '--model' || arg.startsWith('--model='))).toBe(false);
    expect(respawn.argv.some((arg) => arg === '--model-id' || arg.startsWith('--model-id='))).toBe(false);
    expect(respawn.initialEvidence).toBe('written');
    // Truthful current observation, and no intent was invented by the restore.
    const current = await pollCanonical(page, session.sid,
      (facts) => facts.owner?.processGeneration === respawn.processGeneration && facts.modelState?.providerSessionId === session.thread,
      'the new lifetime publishes its own current observation');
    expect(current.modelState.selection?.value ?? null).not.toBe('claude-fable-5-1');
    expect(readStoreInvariants([session.sid]).intents).toEqual([]);
    const file = testInfo.outputPath('scenario-4-respawn-receipt.json');
    fs.writeFileSync(file, JSON.stringify({ first: before[0].body, respawn, seed, current }, null, 2));
    await testInfo.attach('scenario-4-respawn-receipt.json', { path: file, contentType: 'application/json' });
  });

  // ── Scenario 4b ───────────────────────────────────────────────────────────────
  // The deliberately WITHHELD initial evidence variant: the same host-disabled fresh respawn, but the
  // fixture writes no provider MODEL record (the caller's resume seed file and the footer/receipt stay).
  // This must read as a qualified UNKNOWN/partial observation -- never as a stale compatibility
  // headline and never as a blanket block of the native resume path.
  test('a respawn whose provider model evidence is withheld reads as unknown, not as a stale compatibility headline', async ({ page }, testInfo) => {
    test.setTimeout(300_000);
    const hostsDisabled = { ...evidenceEnv, CTM_SESSION_HOST_PROCESS: '0', CTM_SESSION_HOST_POOL: '0' };
    await restartServer({ env: hostsDisabled });
    await openCTM(page);
    const session = await createFixtureSession(page, {
      thread: crypto.randomUUID(), marker: `OWNU${crypto.randomUUID().slice(0, 6)}`,
      initial: 'claude-sonnet-5-1', extraControl: { initialEvidence: false },
    });
    const first = receiptsFor(session.marker);
    expect(first).toHaveLength(1);
    expect(first[0].body.initialEvidence).toBe('withheld');
    // The caller's resume seed file still supplies a valid identity for the launch.
    expect(fs.readFileSync(first[0].body.transcriptPath, 'utf8')).toContain(session.thread);
    // Truthful withheld-evidence shape: the fixture writes NO provider record when the evidence is
    // withheld (tests/fixtures/resume-agents/claude:448-463 writes only through `initialEvidence`), so
    // the receipt's provider-file list is exactly empty. The one file the launch validated is the
    // caller's own resume seed asserted directly above -- not a provider observation.
    expect(first[0].body.providerFiles).toEqual([]);

    // The stale COMPATIBILITY value is seeded (closed DB) on the real existing row, so a restore that
    // trusted compatibility state would paint it and this case could detect that.
    const staleSeed = {};
    await restartServer({
      abrupt: true,
      env: hostsDisabled,
      beforeSpawn: (dataDir) => {
        const base = path.join(dataDir, 'task-manager.db');
        let baseDb = null;
        let coreDb = null;
        try {
          baseDb = new Database(base, { readonly: true, fileMustExist: true });
          const routeRow = baseDb.prepare('SELECT value FROM settings WHERE key = ?').get('domain_routing_flip:core');
          let flipState = 'absent';
          if (routeRow) {
            const parsed = JSON.parse(routeRow.value);
            if (parsed !== 'flipped' && parsed !== 'pre-flip') throw new Error(`Model seed: unknown core flip state ${JSON.stringify(parsed)}`);
            flipState = parsed;
          }
          let corePath = resolveTableDbPath('startup_tasks', base, { splitEnabled: true, flipped: flipState === 'flipped' });
          if (!fs.existsSync(corePath)) throw new Error(`Model seed: core resolves to ${path.basename(corePath)} (flip=${flipState}) which is missing`);
          coreDb = new Database(corePath, { fileMustExist: true });
          coreDb.pragma('busy_timeout = 5000');
          staleSeed.taskBefore = coreDb.prepare('SELECT ctm_session_id, args, model_id FROM startup_tasks WHERE ctm_session_id = ?').get(session.sid);
          if (!staleSeed.taskBefore) throw new Error(`Model seed: no startup_tasks row for ${session.sid}`);
          coreDb.prepare('UPDATE startup_tasks SET model_id = ? WHERE ctm_session_id = ?').run('claude-fable-5-1', session.sid);
          staleSeed.taskAfter = coreDb.prepare('SELECT ctm_session_id, args, model_id FROM startup_tasks WHERE ctm_session_id = ?').get(session.sid);
          staleSeed.intent = coreDb.prepare('SELECT * FROM session_model_intent WHERE ctm_session_id = ?').get(session.sid) || null;
        } finally {
          try { coreDb?.close(); } catch { /* expected: already closed */ }
          try { baseDb?.close(); } catch { /* expected: already closed */ }
        }
      },
    });
    expect(staleSeed.taskAfter.model_id).toBe('claude-fable-5-1');
    expect(staleSeed.intent, 'approved intent is ABSENT, so a stale pin would be unsanctioned').toBeNull();
    await openCTM(page);
    await waitForTerminalOutput(page, `MODEL_EVIDENCE_READY claude ${session.marker}`, { sessionId: session.sid });
    expect(receiptsFor(session.marker).find((row) => row.body.pid !== first[0].body.pid).body.initialEvidence).toBe('withheld');
    // The native resume path is NOT blocked: the logical session is still present and its own thread
    // is still the owner.
    const owner = await pollCanonical(page, session.sid,
      (facts) => facts.owner?.providerSessionId === session.thread,
      'the withheld-evidence lifetime still owns its native thread');
    expect(owner.owner.processGeneration).toBeGreaterThan(0);
    // And the headline is a truthful unknown/partial -- never the stale compatibility model.
    const headline = await page.locator(`.model-switch-chip[data-session-id="${session.sid}"] .model-chip-lead`).innerText();
    expect(headline).not.toContain('claude-fable-5-1');
    const status = await page.evaluate((sid) => window._ctmState.sessions.get(sid)?.meta?.model_observation_health?.status ?? null, session.sid);
    expect(['unavailable', 'partial', 'current', null]).toContain(status);
    expect(status, 'withheld evidence is never reported as a healthy current provider fact').not.toBe('current');
    const withheldFile = testInfo.outputPath('scenario-4b-withheld.json');
    fs.writeFileSync(withheldFile, JSON.stringify({ staleSeed, receipts: receiptsFor(session.marker).map((row) => ({ pid: row.body.pid, generation: row.body.processGeneration, initialEvidence: row.body.initialEvidence })), owner: owner.owner, headline, status }, null, 2));
    await testInfo.attach('scenario-4b-withheld.json', { path: withheldFile, contentType: 'application/json' });
  });

  // ── Scenario 5 ────────────────────────────────────────────────────────────────
  // The ACTUAL registered attach route (`POST /api/sessions/attach`; never the nonexistent
  // /api/attach), with a live valid .jsonl under the isolated CLAUDE_CONFIG_DIR. The attach route
  // allocates its tab UUID AND spawns the child before it can answer, so the fixture controls are
  // PREINSTALLED under the PROVIDER THREAD; the CTM id is still taken from the real
  // process/receipt, never guessed from the thread.
  test('POST /api/sessions/attach attaches the real transcript and the child receipt agrees', async ({ page }, testInfo) => {
    test.setTimeout(300_000);
    const thread = crypto.randomUUID();
    const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ownership-attach-')));
    seedTranscript(thread, cwd);
    const marker = `OWNAT${crypto.randomUUID().slice(0, 6)}`;
    // Preinstalled BEFORE the request: the attach child can start before the response is seen.
    fs.writeFileSync(path.join(controlDir, `provider-${thread}.json`),
      JSON.stringify({ thread, marker, initial: 'claude-sonnet-5-1' }));
    const response = await page.evaluate(async ({ providerSessionId, dir }) => {
      const res = await fetch('/api/sessions/attach', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: providerSessionId, cwd: dir }),
      });
      let body = null;
      try { body = await res.json(); } catch { body = null; }
      return { status: res.status, body };
    }, { providerSessionId: thread, cwd });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    // The attach route answers { ok, tab_id: <CTM session id>, session_id: <provider thread> }.
    expect(response.body?.session_id).toBe(thread);
    const sid = response.body?.tab_id;
    expect(typeof sid, JSON.stringify(response.body)).toBe('string');
    // The CTM id is confirmed from the real process identity, not derived from the thread.
    writeControl(sid, { thread, marker, initial: 'claude-sonnet-5-1' });
    // The attach route registers its session SERVER-side and answers before the client has any
    // surface for it: server.js apiAttachSession does `sessions.set(tabId, session)` +
    // broadcastSessionList(true) and never emits a `created` frame, so nothing activates the new
    // tab for us (unlike createSession, helpers/terminal-helpers.js:136-159). An inactive tab's
    // frames are not parsed into a terminal buffer, so point the client at the attached tab first;
    // the ready frame below is then read from this session's own parser, not from a stale surface.
    await switchTab(page, sid);
    await waitForTerminalOutput(page, `MODEL_EVIDENCE_READY claude ${marker}`, { sessionId: sid });
    await expect.poll(() => receiptsFor(marker).length, { message: 'the attached child wrote its receipt' }).toBe(1);
    const receipt = receiptsFor(marker)[0].body;
    assertWhitelistedReceipt(receipt);
    expect(receipt.providerThreadId).toBe(thread);
    expect(receipt.ctmSessionId).toBe(sid);
    expect(receipt.controlSources.thread).toBe('file');
    // The attach route persists the provider identity through the SAME atomic
    // createSessionWithStartupTaskWithRetry helper as the ordinary create path, so the model store's
    // owner bind finds its ctm_sessions/agent_sessions owner row and the durable model state lands.
    // The title/child ready frame is not the write, so poll the authoritative store.
    await expect.poll(() => readStoreInvariants([sid]).modelState.length, {
      message: 'the attach route durably bound a model-state owner for the attached session',
    }).toBe(1);
    const store = readStoreInvariants([sid]);
    expect(store.modelState.map((row) => row.provider_session_id), 'the durable model state names the real provider thread').toEqual([thread]);
    expect(store.agentSessions.map((row) => row.agent_session_id), 'the owner row names the real provider thread').toContain(thread);
    // The startup/native task must name the SAME provider UUID the child actually resumed.
    const task = store.startupTasks.find((row) => row.id === sid);
    expect(task, 'the attach created a startup task for the returned session').toBeTruthy();
    expect(JSON.parse(task.args || '[]'), 'the startup args name the real provider thread').toContain(thread);
    const file = testInfo.outputPath('scenario-5-attach-receipt.json');
    fs.writeFileSync(file, JSON.stringify({ status: response.status, sessionId: sid, receipt }, null, 2));
    await testInfo.attach('scenario-5-attach-receipt.json', { path: file, contentType: 'application/json' });
  });

  // ── Scenario 6 ────────────────────────────────────────────────────────────────
  // Viewing only: real chip opens, tab switches, a NON-DESTRUCTIVE client surface disposal + lazy
  // reconstruction (the existing test seam: real `_disposeSessionClientSurface` + `_createTerminalStub`
  // + a real tab click -- never a × kill, never an injected model-state frame), a reload and the real
  // phone detail. The complete cycle must post ZERO lead-model requests, and the child lifetime must be
  // unchanged across it. The eventual GET behavior is untouched (no GET is stubbed or blocked).
  test('viewing only (chips, tabs, reload, phone detail) posts zero model changes', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    const session = await createFixtureSession(page, { thread: crypto.randomUUID(), marker: `OWNV${crypto.randomUUID().slice(0, 6)}`, initial: 'claude-sonnet-5-1' });
    const other = await createFixtureSession(page, { thread: crypto.randomUUID(), marker: `OWNW${crypto.randomUUID().slice(0, 6)}`, initial: 'claude-sonnet-5-1' });
    expect(leadModelPosts).toHaveLength(0);
    const receiptsBefore = receiptsFor(session.marker);
    expect(receiptsBefore).toHaveLength(1);

    // Only the ACTIVE session's chip is reparented into the shared toolbar (#tabbar-session-controls,
    // public/js/core/session-commands.js:105-143); every other session's chip still sits inside a
    // hidden term-container, so a bare click is intercepted by the visible session's `.xterm-screen`.
    // Activate the tab whose chip is about to be clicked.
    await switchTab(page, session.sid);
    await page.locator(`.model-switch-chip[data-session-id="${session.sid}"]`).click();
    await expect(page.locator('.ctm-model-picker')).toBeVisible();
    await page.keyboard.press('Escape');
    await switchTab(page, other.sid);
    await page.locator(`.model-switch-chip[data-session-id="${other.sid}"]`).click();
    await expect(page.locator('.ctm-model-picker')).toBeVisible();
    await page.keyboard.press('Escape');
    await switchTab(page, session.sid);
    await switchTab(page, other.sid);

    // Non-destructive client-surface disposal + lazy reconstruction (real helpers, real tab clicks).
    await page.evaluate((sessionId) => {
      const chipBefore = document.querySelector(`.model-switch-chip[data-session-id="${sessionId}"]`);
      if (chipBefore) chipBefore.dataset.preDisposal = 'stale';
      const s = window._ctmState.sessions.get(sessionId);
      const meta = s.meta;
      window._disposeSessionClientSurface(s);
      window._ctmState.sessions.delete(sessionId);
      window._createTerminalStub(sessionId);
      window._ctmState.sessions.get(sessionId).meta = meta;
    }, session.sid);
    await page.locator(`#tabbar .tab[data-session-id="${other.sid}"]`).click();
    await page.locator(`#tabbar .tab[data-session-id="${session.sid}"]`).click();
    const recreated = page.locator(`.model-switch-chip[data-session-id="${session.sid}"]`);
    await expect(recreated).toBeVisible();
    await expect(recreated).not.toHaveAttribute('data-pre-disposal', 'stale');
    await expect(recreated.locator('.model-chip-lead')).toBeVisible();
    // The provider was never signalled: the SAME physical lifetime is still the owner.
    expect(receiptsFor(session.marker)).toHaveLength(1);

    await page.reload();
    await openCTM(page);
    const phone = await openPhoneDetail(page, session.sid);
    const phoneChip = phone.chip;
    const phoneShot = testInfo.outputPath('scenario-6-phone.png');
    await page.screenshot({ path: phoneShot });
    await phoneChip.click();
    await page.keyboard.press('Escape');
    expect(leadModelPosts).toHaveLength(0);
    expect(receiptsFor(session.marker), 'viewing never replaced the provider lifetime').toHaveLength(1);
    expect(receiptsFor(session.marker)[0].body.pid).toBe(receiptsBefore[0].body.pid);
    expect(receiptsFor(session.marker)[0].body.processGeneration).toBe(receiptsBefore[0].body.processGeneration);
    const phoneHtml = testInfo.outputPath('scenario-6-phone-detail.html');
    fs.writeFileSync(phoneHtml, await page.locator('#detail-model-control').evaluate((node) => node.outerHTML));
    await testInfo.attach('scenario-6-phone.png', { path: phoneShot, contentType: 'image/png' });
    await testInfo.attach('scenario-6-phone-detail.html', { path: phoneHtml, contentType: 'text/html' });
    await restoreViewport(page, phone.previousViewport);
  });

  // ═══ The login-free restart proof of the pin and its transcript backfill ═══════════════════════
  //
  // Everything below runs against the SAME real pair as the ownership scenarios above: a real WS create, the real CTM
  // server, the real spawn allocator/generation, the real `bin/claude-hook.js` bridge and the real
  // durable stores. The provider is the synthetic fixture; no native CLI, account or login is involved.
  //
  // The two session HOSTS are disabled for these tests (`CTM_SESSION_HOST_PROCESS=0`, as Scenario 4 does):
  // a graceful restart leaves a session host ALIVE, and a surviving host is ADOPTED over its socket
  // instead of being respawned (Scenario 1b proves that path) — adoption replays no argv, so the pin could
  // never be observed. With the hosts off, the restore is a genuine fresh `claude --resume` spawn.
  //
  // TWO environment facts, both observed in a real run, are load-bearing here:
  //
  // 1. `abrupt: true`. A GRACEFUL restart (`restartServer({env})`, no `abrupt`) tears every non-hosted
  //    session down on the way out, and the next boot's restore head then finds `startupTasks=0`
  //    (server.js:57664): the tab is gone, `switchTab` throws. The harness's established recipe for
  //    "a fresh respawn with both session hosts disabled" is the abrupt one (Scenarios 4 and 4b), which is
  //    what makes this a restore launch at all. Not a product bug — a graceful CTM restart is expected
  //    to run with live session hosts, which these tests deliberately disable.
  //
  // 2. `ANTHROPIC_MODEL` must be ABSENT (or empty) in the launch env. The pin is rung 3 of the launch
  //    ladder (lib/launch-model-override.js:215-217, :250-252): a non-empty `ANTHROPIC_MODEL` is rung 2
  //    and is kept exactly as given, so the pin is deliberately NOT appended — observed live as the
  //    `lead-model-launch-pin` diagnostic `{"applied":false,"reason":"explicit_env_model"}`. CTM
  //    spawns its own agent sessions with `ANTHROPIC_MODEL` set (its own workers are the evidence) and
  //    the render harness spreads `process.env` into the CTM server it boots (`_renderEnv`,
  //    tests/rendering/helpers/dev-server.js:563-564), so a run started from inside CTM inherits one.
  //    These tests prove rung 3, so the ambient rung-2 value is cleared for the session's whole
  //    lifetime; an empty string is not a rung-2 model.
  //
  // A FUNCTION, not a constant: `evidenceEnv` is filled by this file's `beforeAll`, so spreading it
  // once at describe-registration time would capture `null` (no fixture evidence mode, no receipt or
  // control dirs — the fixture then falls to its default `fail` mode and exits 1 before painting).
  const pinTestEnv = () => ({
    ...evidenceEnv,
    CTM_SESSION_HOST_PROCESS: '0',
    CTM_SESSION_HOST_POOL: '0',
    ANTHROPIC_MODEL: '',
  });

  // One real native `/model` switch through the actual bridge, and the pin row it must leave behind.
  // `source` reaches the runtime as `providerSource` and `requestedModel` as `requestedModel`
  // (lib/model-switch-event.js:96) — the two fields lib/launch-model-pin-capture.js:135-178 decides on.
  async function capturePinViaNativeSwitch(page, { session, seq, source, requestedModel, model }) {
    await sendInput(page, `CTM_MODEL_EVENT ${JSON.stringify({
      seq, kind: 'switch', model, effort: 'high', source, requestedModel, outcome: null,
    })}\n`);
    // The acknowledgement is painted only after the REAL bridge child exited, i.e. after the hook
    // POST was made; the durable row is written asynchronously behind it, so poll the store.
    await waitForTerminalOutput(page, `MODEL_ACK:${session.marker}:${seq}`, { sessionId: session.sid });
    await expect.poll(() => readPinAndBackfill(session.sid).pin?.model ?? null, {
      message: `the native ${source} switch durably pins ${JSON.stringify(requestedModel)}`,
      timeout: 0,
    }).toBe(requestedModel === null ? 'default' : requestedModel);
    return readPinAndBackfill(session.sid);
  }

  // Restart on the SAME data dir with both hosts disabled, then bring the restored tab back up through
  // its public URL — a deferred restore starts on first activation, an eager one is already live.
  // `abrupt: true` is required (see the environment note above): a graceful teardown of a non-hosted
  // session leaves the next boot with `startupTasks=0` and no tab to activate.
  async function restartAndReactivate(page, session, restartEnv) {
    await restartServer({ abrupt: true, env: restartEnv });
    await openCTM(page, { hash: `session=${session.sid}` });
    await switchTab(page, session.sid);
    await waitForTerminalOutput(page, `MODEL_EVIDENCE_READY claude ${session.marker}`, { sessionId: session.sid });
    await expect.poll(() => receiptsFor(session.marker).length, {
      message: `the respawned fixture wrote its own receipt for ${session.marker}`, timeout: 0,
    }).toBe(2);
  }

  // ── Scenario 7 ────────────────────────────────────────────────────────────────
  test('a captured Opus pin is replayed as --model opus on the next restart', async ({ page }, testInfo) => {
    test.setTimeout(300_000);
    await restartServer({ env: pinTestEnv() });
    await openCTM(page);
    const session = await createFixtureSession(page, {
      thread: crypto.randomUUID(), marker: `PINA${crypto.randomUUID().slice(0, 6)}`, initial: 'claude-sonnet-5-1',
    });
    const first = receiptsFor(session.marker);
    expect(first, 'one lifetime before the restart').toHaveLength(1);
    const firstPid = first[0].body.pid;
    // Nothing pinned the session yet, and the first launch carried no model flag.
    expect(readPinAndBackfill(session.sid).pin, 'no pin before the switch').toBeNull();
    expect(modelPinFromArgv(first[0].body.argv), 'the initial launch carries no pin').toBeNull();

    // `requestedModel: 'opus'` from `source: 'command'` is stored VERBATIM by
    // lib/launch-model-pin-capture.js:168-178 (`isValidOverrideModel('opus')` admits the alias and
    // `model: event.requestedModel.trim()` is the row value).
    const pinned = await capturePinViaNativeSwitch(page, {
      session, seq: 1, source: 'command', requestedModel: 'opus', model: 'opus',
    });
    expect(pinned.pin).toMatchObject({ ctm_session_id: session.sid, agent: 'claude', model: 'opus', source: 'native-command' });
    expect(pinned.pin.process_generation).toBeGreaterThanOrEqual(0);
    expect(String(pinned.pin.evidence_id || '').length, 'the pin names its durable evidence').toBeGreaterThan(0);

    await restartAndReactivate(page, session, pinTestEnv());
    const respawn = respawnReceiptFor(session.marker, firstPid);
    assertWhitelistedReceipt(respawn);
    expect(respawn.providerThreadId, 'the same logical provider thread').toBe(session.thread);
    expect(respawn.processGeneration, 'a genuinely new lifetime').toBeGreaterThan(first[0].body.processGeneration);
    expect(respawn.argv, 'the redacted argv keeps the semantic --model flag').toContain('--model');
    expect(modelPinFromArgv(respawn.argv), 'the pin was replayed as --model opus').toBe('opus');
    const file = testInfo.outputPath('pin-scenario-1-opus-pin.json');
    fs.writeFileSync(file, JSON.stringify({ pin: pinned.pin, firstArgv: first[0].body.argv, respawnArgv: respawn.argv }, null, 2));
    await testInfo.attach('pin-scenario-1-opus-pin.json', { path: file, contentType: 'application/json' });
  });

  // ── Scenario 8 ────────────────────────────────────────────────────────────────
  test('a captured Default pin is replayed as --model default on the next restart', async ({ page }, testInfo) => {
    test.setTimeout(300_000);
    await restartServer({ env: pinTestEnv() });
    await openCTM(page);
    const session = await createFixtureSession(page, {
      thread: crypto.randomUUID(), marker: `PINB${crypto.randomUUID().slice(0, 6)}`, initial: 'claude-sonnet-5-1',
    });
    const first = receiptsFor(session.marker);
    expect(first, 'one lifetime before the restart').toHaveLength(1);
    const firstPid = first[0].body.pid;
    expect(readPinAndBackfill(session.sid).pin, 'no pin before the switch').toBeNull();

    // `requested_model === null` is the USER CHOOSING DEFAULT, and Default is a VALUE the CLI
    // resolves — lib/launch-model-pin-capture.js:153-163 stores the literal LAUNCH_PIN_DEFAULT
    // ('default', ibid.:65) rather than clearing the row, so the next resume replays `--model default`
    // instead of silently following the managed policy.
    const pinned = await capturePinViaNativeSwitch(page, {
      session, seq: 1, source: 'picker', requestedModel: null, model: 'claude-sonnet-5-1',
    });
    expect(pinned.pin).toMatchObject({ ctm_session_id: session.sid, agent: 'claude', model: 'default', source: 'native-command' });
    expect(pinned.pin.model, 'Default is stored as a model, never as the absence of a pin').not.toBeNull();

    await restartAndReactivate(page, session, pinTestEnv());
    const respawn = respawnReceiptFor(session.marker, firstPid);
    assertWhitelistedReceipt(respawn);
    expect(respawn.providerThreadId, 'the same logical provider thread').toBe(session.thread);
    expect(respawn.argv, 'the redacted argv keeps the semantic --model flag').toContain('--model');
    expect(modelPinFromArgv(respawn.argv), 'the pin was replayed as --model default').toBe('default');
    const file = testInfo.outputPath('pin-scenario-2-default-pin.json');
    fs.writeFileSync(file, JSON.stringify({ pin: pinned.pin, firstArgv: first[0].body.argv, respawnArgv: respawn.argv }, null, 2));
    await testInfo.attach('pin-scenario-2-default-pin.json', { path: file, contentType: 'application/json' });
  });

  // ── Scenario 9: the restore-time backfill end to end ─────────────────────────
  test('a session with no pin rows its choice from the transcript echo at restore and replays it', async ({ page }, testInfo) => {
    test.setTimeout(300_000);
    await restartServer({ env: pinTestEnv() });
    await openCTM(page);
    const thread = crypto.randomUUID();
    // The `/model` confirmation record, VERBATIM from the Opus row of the echo vocabulary
    // table (`['Set model to \`Opus 5.5\` and saved as your default for new sessions', 'opus']`,
    // ECHO_ROWS in tests/launch-model-pin-backfill.test.js) in that file's `userEcho` shape:
    // `type:'user'` with a STRING `message.content` wrapped in `<local-command-stdout>`. Its
    // `sessionId` MUST be the resumed thread — a root record of ANOTHER session never pins.
    const opusEcho = {
      type: 'user', sessionId: thread, isSidechain: false, uuid: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: '<local-command-stdout>Set model to `Opus 5.5` and saved as your default for new sessions</local-command-stdout>' },
    };
    const session = await createFixtureSession(page, {
      thread, marker: `PINC${crypto.randomUUID().slice(0, 6)}`, initial: 'claude-sonnet-5-1', extraRecords: [opusEcho],
    });
    const first = receiptsFor(session.marker);
    expect(first, 'one lifetime before the restart').toHaveLength(1);
    const firstPid = first[0].body.pid;
    // The seeded echo really is in the transcript the launch resumes (never a claim from the caller).
    const seededText = fs.readFileSync(first[0].body.transcriptPath, 'utf8');
    expect(seededText, 'the seeded /model echo is in the resumed transcript').toContain(opusEcho.message.content);

    // NO switch is ever delivered, so nothing writes a pin and the restore-time backfill is the ONLY
    // writer — the cohort this step exists for. Neither the row nor its diagnostic exists yet.
    const before = readPinAndBackfill(session.sid);
    expect(before.pin, 'no pin row before the restart').toBeNull();
    expect(before.backfill, 'the backfill has not run yet').toHaveLength(0);

    await restartAndReactivate(page, session, pinTestEnv());

    // The restore launch recorded its one bounded diagnostic (lib/launch-model-pin-backfill.js:51,
    // :335-342) and the row it inserted is the WEAKEST writer: generation 0, native-command, and an
    // evidence id naming the transcript record that decided (:294-301).
    await expect.poll(() => readPinAndBackfill(session.sid).backfill.map((row) => row.details.outcome), {
      message: 'the restore launch recorded the backfill diagnostic', timeout: 0,
    }).toEqual(['pinned']);
    const after = readPinAndBackfill(session.sid);
    expect(after.backfill[0].details).toMatchObject({ outcome: 'pinned', model: 'opus', display: 'Opus 5.5' });
    expect(after.pin, 'the backfill inserted the missing pin').not.toBeNull();
    expect(after.pin).toMatchObject({ ctm_session_id: session.sid, agent: 'claude', model: 'opus', source: 'native-command', process_generation: 0 });
    expect(String(after.pin.evidence_id), 'the pin names the transcript record').toMatch(/^transcript:/);

    // ...and the EXISTING sync replay then read that row into THIS spawn's argv (there is no second
    // replay path): lib/session-create/provider-process.js:836-843.
    const respawn = respawnReceiptFor(session.marker, firstPid);
    assertWhitelistedReceipt(respawn);
    expect(respawn.providerThreadId, 'the same logical provider thread').toBe(session.thread);
    expect(respawn.argv, 'the redacted argv keeps the semantic --model flag').toContain('--model');
    expect(modelPinFromArgv(respawn.argv), 'the backfilled pin was replayed as --model opus').toBe('opus');
    const file = testInfo.outputPath('pin-scenario-3-backfill.json');
    fs.writeFileSync(file, JSON.stringify({ seededEcho: opusEcho, before, after: { pin: after.pin, backfill: after.backfill }, respawnArgv: respawn.argv }, null, 2));
    await testInfo.attach('pin-scenario-3-backfill.json', { path: file, contentType: 'application/json' });
  });

  // ═══ Claude routed native continuation ═══════════════════════════════════════════════════════
  //
  // Browser plus restart. The regression this exists for: the picker offered a Claude lead a routed model and
  // the production history runtime refused EVERY non-Codex source with `source_harness_unsupported`,
  // while a browser fixture that fulfilled a successful POST and a stubbed controller kept the suite
  // green. Nothing here mocks the switch, the launch, the observation or the store.
  //
  // REAL: the shared picker (public/js/session-model-picker.js) opened by a real click, the real
  // POST /api/sessions/:id/lead-model handler, the real controller/state machine
  // (lib/lead-model-switch.js), the real park + relaunch of the SAME session, the real provider
  // observation, the real durable store (coding_session_model_state, session_model_intent,
  // session_lead_route), the real restart and the real restore. The ONLY request instrumentation is
  // this describe's counting PASSTHROUGH on the lead-model POST (registered in beforeEach, forwards
  // with route.fallback(), never fulfils).
  //
  // SYNTHETIC: Memda's route leaf data (helpers/claude-routed-provider.js -- one loopback route row
  // and one identity-grouped catalog item) and the provider CLI itself (the harness's `claude` fixture
  // in CTM_FAKE_MODEL_EVIDENCE mode). No real model, account or credential is involved and the
  // upstream is a loopback stub, so this qualifies CTM's orchestration and the route contract --
  // never a commercial upstream's quality.

  // The switch runs with the session hosts at their default (the relaunch is CTM's own park+spawn),
  // while the cold-restore leg uses the established hosts-disabled recipe (Scenarios 4 and 7-9) so the
  // restored tab is a genuine fresh `claude --resume` spawn. ANTHROPIC_MODEL must be ABSENT in both
  // (lib/launch-model-override.js rung 2 would otherwise win over the routed model flag). The fake
  // Memda needs no env at all: it takes the harness pair's own `memdaPort`, which is what the live
  // CTM child has frozen as MEMDA_PORT.
  // A FUNCTION, not a constant, for the same reason `pinTestEnv` above is one: `evidenceEnv` is filled
  // by this file's `beforeAll`, so spreading it once at describe-registration time would capture `null`
  // (no fixture evidence mode, no receipt/control dirs). Each restart call spreads it at execution time.
  // `provider.env` carries OAUTH_PROXY_PORT for THIS fixture's own proxy/native pair: the render env
  // sets none, so CTM's supervisor would otherwise bind the shared developer default (3459) and the
  // switch would be refused `proxy_unhealthy`.
  const switchEnv = (provider) => ({ ...evidenceEnv, ANTHROPIC_MODEL: '', ...provider.env });
  const restoreEnv = (provider) => ({ ...pinTestEnv(), ...provider.env });

  async function readLeadRequest(page, sessionId) {
    return page.evaluate(async (sid) => {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}/lead-model/request`);
      if (!res.ok) return { status: res.status, request: null };
      const body = await res.json();
      return { status: res.status, request: body?.request ?? null };
    }, sessionId);
  }

  // Poll a REAL read until the predicate accepts it, then hand the captured value to the assertions.
  // No sleep and no fixed budget of its own: the test's own timeout is the hang guard.
  async function pollValue(read, predicate, message) {
    let last = null;
    await expect.poll(async () => {
      last = await read();
      return predicate(last) ? true : null;
    }, { message, timeout: 0 }).toBe(true);
    return last;
  }

  // The request's own terminal states. A switch that fails or is cancelled while a caller is waiting
  // for `awaiting_turn`/`applied` is a RESULT, not a slow host: report its bounded reason immediately
  // instead of polling out the whole test budget. `accept` still wins, so a caller waiting for
  // `cancelled` is unaffected.
  const TERMINAL_LEAD_REQUEST_STATES = new Set(['failed', 'cancelled']);
  async function pollLeadRequest(page, sessionId, accept, message) {
    return pollValue(async () => {
      const value = await readLeadRequest(page, sessionId);
      const request = value?.request || null;
      if (request && TERMINAL_LEAD_REQUEST_STATES.has(request.state) && !accept(value)) {
        const detail = String(request.detail || request.failure_detail || '').slice(0, 200);
        throw new Error(`${message}: the request settled as ${request.state}`
          + ` (reason=${request.reason || 'none'}, detail=${detail || 'none'})`);
      }
      return value;
    }, accept, message);
  }

  // Restoring the captured source after a cancellation is a REAL production step of its own
  // (lib/lead-model-switch.js recoverAbandonedSource): once it fails, the controller publishes
  // `recovery_reason: 'source_recovery_failed'` and no recovered lifetime will ever write a receipt, so
  // waiting for one only burns the test budget. Read the controller alongside the receipts and repeat
  // its own bounded reason at once. A genuine recovery publishes no `recovery_reason`, so this can
  // never mask a slow host or a real success.
  async function pollRecoveredReceipt(page, sessionId, readRecovered, message) {
    return pollValue(async () => {
      const request = (await readLeadRequest(page, sessionId))?.request || null;
      const recoveryReason = request?.recovery_reason
        || (/source_recovery_failed/.test(String(request?.detail || '')) ? 'source_recovery_failed' : null);
      if (recoveryReason) {
        throw new Error(`${message}: the controller reported a FAILED source recovery`
          + ` (recovery_reason=${recoveryReason}, state=${request?.state || 'none'},`
          + ` detail=${String(request?.detail || '').slice(0, 200) || 'none'})`);
      }
      return readRecovered();
    }, (value) => value !== null, message);
  }

  // The shared picker is opened by a real click on the session's own chip, the routed row is chosen
  // from the catalog-backed group, and Apply is the real button -- the same three steps a person takes.
  async function applyRoutedLeadPick(page, session, { rowMatch = /DeepSeek/ } = {}) {
    const chip = page.locator(`.model-switch-chip[data-session-id="${session.sid}"]`);
    await expect(chip, 'the session renders its model chip').toBeVisible();
    await chip.click();
    const picker = page.locator('.ctm-model-picker');
    await expect(picker, 'the shared picker opens on the chip click').toBeVisible();
    const routedRow = picker.getByRole('option').filter({ hasText: rowMatch }).first();
    await expect(routedRow, 'the routed catalog row is offered for this Claude lead').toHaveCount(1);
    await routedRow.click();
    const apply = picker.locator('.memda-model-apply');
    await expect(apply).toHaveText('Use for this session');
    // The reviewed Apply is enabled only once THIS view's own owner/revision snapshot is accepted, so
    // an enabled button is itself evidence that the real options envelope matched the real session.
    await expect(apply, 'the reviewed Apply is enabled for the real owner').toBeEnabled();
    // Capture the REAL POST before it can be answered: a refused switch is a bounded result, not a
    // 60 s picker-close mystery. The describe's own route handler is a counting passthrough, so the
    // response read here is production's.
    const posted = page.waitForResponse((res) => res.request().method() === 'POST'
      && new URL(res.url()).pathname === `/api/sessions/${encodeURIComponent(session.sid)}/lead-model`);
    await apply.click();
    const response = await posted;
    if (!response.ok()) {
      let refusal = null;
      try { refusal = await response.json(); } catch { refusal = null; }
      throw new Error(`lead-model POST refused: HTTP ${response.status()} `
        + `${String(JSON.stringify(refusal)).slice(0, 300)}`);
    }
    await expect(picker).toHaveCount(0);
  }

  // The fixture provider CLI publishes its launch state but never emits the completion hook a real
  // `claude` sends when its turn ends, so CTM would sit on the source's own idle deadline (~85-90 s)
  // before it can hand the lifetime off. This posts the SAME real provider hook the target park below
  // posts -- a declaration that the provider is idle, through the supported route, and never a private
  // flag, a stubbed controller, a shortened timeout or a performance assertion.
  async function declareProviderIdle(page, sessionId, label) {
    const res = await page.request.post(`${getBaseURL()}/hook/claude/stop`, {
      data: { ctm_id: sessionId, hook_event_name: 'Stop' },
    });
    expect(res.ok(), `${label}: the real provider Stop hook was refused (${res.status()})`).toBeTruthy();
  }

  test('Claude routed native continuation: a real Apply reaches the controller and commits route, model and thread only on the exact completed turn', async ({ page }, testInfo) => {
    test.setTimeout(420_000);
    // Earlier cases seed provider transcripts in this file's data directory. A fresh
    // isolated server gives these long continuation cases their own fixture history;
    // their source/target/cold-restore lifetimes still share this new directory.
    await freshServerForFile('model-selector-routed-continuation');
    setEvidenceEnv();
    const provider = await startClaudeRoutedProvider();
    try {
      await routedSwitchBody(page, testInfo, provider);
    } finally {
      await provider.stop();
    }
  });

  // The routed-switch body, kept as its own function so the fake provider's port is released even when
  // an assertion throws (the try/finally recipe this suite already uses for its own Memda stubs).
  async function routedSwitchBody(page, testInfo, provider) {
    await restartServer({ env: switchEnv(provider) });
    await provider.start();
    await openCTM(page);
    const session = await createFixtureSession(page, {
      thread: crypto.randomUUID(), marker: `RTEA${crypto.randomUUID().slice(0, 6)}`, initial: 'claude-sonnet-5-1',
    });
    const source = receiptsFor(session.marker)[0].body;
    assertWhitelistedReceipt(source);
    // The picker's own snapshot is read from THIS published state, so the source must have published
    // BOTH its owner and its native initial model before the source/intent snapshot below and before
    // the picker opens: a snapshot taken mid-publish is what makes the switched-to model ambiguous.
    const sourceFacts = await pollCanonical(page, session.sid,
      (facts) => facts.owner?.providerSessionId === session.thread
        && facts.modelState?.selection?.value === 'claude-sonnet-5-1',
      'the native source publishes its initial model and its own owner before the switch');
    expect(sourceFacts.modelState.selection.value).toBe('claude-sonnet-5-1');
    // The SOURCE is declared idle before the picker opens, so the controller can park this lifetime
    // immediately instead of waiting out its own idle deadline.
    await declareProviderIdle(page, session.sid, 'source before the routed pick');
    const intentsBefore = readStoreInvariants([session.sid]).intents;
    expect(source.argv, 'the source launch resumes the canonical thread natively').toContain(session.thread);

    // The TARGET lifetime must report the requested model with its provider model evidence WITHHELD,
    // so a durable commit can only come from a real completed turn. Written BEFORE the click: the
    // source process read its own copy at start (its receipt above is unaffected), and the relaunched
    // target reads this file.
    writeControl(session.sid, {
      thread: session.thread, marker: session.marker, initial: ROUTED_WIRE_MODEL, initialEvidence: false,
    });

    await applyRoutedLeadPick(page, session);

    // The browser's own POST reached the REAL controller: this describe's only instrumentation is a
    // counting passthrough, so an unmodified request here is the production body.
    expect(leadModelPosts, 'exactly one real lead-model POST').toHaveLength(1);
    expect(leadModelPosts[0].sessionId).toBe(session.sid);
    expect(leadModelPosts[0].body).toMatchObject({ model_id: ROUTED_WIRE_MODEL, route_id: ROUTED_ROUTE_ID, scope: 'session' });

    // awaiting_turn: the target process is up on the selected model and CTM is waiting for the turn.
    const awaiting = await pollLeadRequest(page, session.sid,
      (value) => value?.request?.state === 'awaiting_turn',
      'the real controller settles at awaiting_turn');
    const requested = awaiting.request;
    expect(JSON.stringify(requested), 'the refusal that hid this integration is gone')
      .not.toContain('source_harness_unsupported');
    expect(requested.cancellable, 'an awaiting_turn request is still cancellable').toBe(true);

    // The relaunch is a genuinely new lifetime of the SAME provider thread, on the selected model.
    const target = await pollValue(
      async () => receiptsFor(session.marker).find((row) => row.body.pid !== source.pid)?.body || null,
      (value) => value !== null, 'the relaunched target writes its own receipt');
    assertWhitelistedReceipt(target);
    expect(target.providerThreadId, 'the routed target resumes the SAME provider thread').toBe(session.thread);
    expect(target.resumedArgvThread).toBe(session.thread);
    expect(target.processGeneration, 'a new lifetime, not a replay').toBeGreaterThan(source.processGeneration);
    expect(target.initialEvidence, 'the target lifetime withheld its provider model evidence').toBe('withheld');
    const argv = target.argv.map((token) => String(token));
    expect(argv, 'the canonical resume flag reaches the target argv').toContain('--resume');
    expect(argv, 'the canonical source id is the resume operand').toContain(session.thread);
    expect(modelPinFromArgv(target.argv), 'the selected route model is the target launch pin').toBe(ROUTED_WIRE_MODEL);
    expect(target.modelExecutionRecipe, 'the target carries a validated execution recipe').not.toBeNull();
    expect(target.modelExecutionRecipe).toMatchObject({
      ctmSessionId: session.sid, providerThreadId: session.thread, harness: 'claude-code',
      routeId: ROUTED_ROUTE_ID, wireModelId: ROUTED_WIRE_MODEL,
    });
    expect(target.modelExecutionRecipe.processGeneration).toBe(target.processGeneration);

    // Startup alone commits NOTHING: no durable intent and no lead route row yet.
    expect(readStoreInvariants([session.sid]).intents, 'a started target is not an applied switch').toEqual(intentsBefore);
    const routeBeforeTurn = readDomain('session_lead_route', (db) => db.prepare(
      'SELECT ctm_session_id, route_id, model FROM session_lead_route WHERE ctm_session_id = ?').get(session.sid) || null);
    expect(routeBeforeTurn.value, 'no durable lead route before the confirming turn').toBeNull();

    // The EXACT completed target turn, through the fixture's real bridge ingress.
    await sendInput(page, `CTM_MODEL_EVENT ${JSON.stringify({
      seq: 1, kind: 'turn', model: ROUTED_WIRE_MODEL, effort: null, source: 'transcript:turn',
      requestedModel: null, outcome: 'completed',
    })}\n`);
    await waitForTerminalOutput(page, `MODEL_ACK:${session.marker}:1`, { sessionId: session.sid });

    // The written record is what the observer reads, so assert its ORDERING here, before the controller
    // poll: the completed turn is emitted AFTER the relaunch the controller asked for, and a fixture
    // that stamped it from its own backdated bootstrap counter would write a turn BEFORE
    // `requested.relaunched_at` -- which the freshness guard refuses as `not_after_relaunch`, surfacing
    // only after the whole poll budget instead of at the write. Two timestamps and one ordering
    // predicate: no duration is bounded anywhere here.
    expect(Number.isFinite(Number(requested.relaunched_at)), 'the controller published the relaunch instant').toBe(true);
    const targetTurnRecords = fs.readFileSync(target.transcriptPath, 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line))
      .filter((record) => JSON.stringify(record).includes(ROUTED_WIRE_MODEL));
    // Withheld target evidence (`initialEvidence: false`): the ONLY record naming the routed model is
    // this test's own completed turn -- never a synthetic identity record written to force the switch
    // through, and never an old-generation record the fixture re-dated.
    expect(targetTurnRecords, 'only the completed target turn names the routed model').toHaveLength(1);
    expect(targetTurnRecords[0].message?.id, 'and it is the SEQ-1 turn this test emitted').toBe(`msg_${session.marker}_1`);
    expect(Date.parse(targetTurnRecords[0].timestamp)).toBeGreaterThan(Number(requested.relaunched_at));

    const applied = await pollLeadRequest(page, session.sid,
      (value) => value?.request?.state === 'applied',
      'the exact completed target turn commits the switch');
    expect(applied.request.route_id).toBe(ROUTED_ROUTE_ID);
    expect(applied.request.model_id).toBe(ROUTED_WIRE_MODEL);
    // The target lifetime withheld its provider model evidence, so the transcript still carries the
    // SOURCE's native identity record: the slot this turn can settle is the COMPLETED TURN, under the
    // exact target owner/generation. `model_state.selection` is deliberately NOT asserted here -- it may
    // legitimately keep naming the old native identity, and asserting it would be asserting the
    // fixture's own withheld evidence rather than the switch.
    const facts = await pollCanonical(page, session.sid,
      (value) => value.modelState?.lastCompletedTurn?.value === ROUTED_WIRE_MODEL
        && value.owner?.providerSessionId === session.thread
        && value.owner?.processGeneration === target.processGeneration,
      'the exact completed target turn is durable under the target owner and generation');
    expect(facts.modelState.providerSessionId).toBe(session.thread);
    expect(facts.modelState.processGeneration).toBe(target.processGeneration);
    const routeAfter = readDomain('session_lead_route', (db) => db.prepare(
      'SELECT ctm_session_id, route_id, model FROM session_lead_route WHERE ctm_session_id = ?').get(session.sid) || null);
    expect(routeAfter.value, 'the durable lead route is the picked route/model pair').toMatchObject({
      ctm_session_id: session.sid, route_id: ROUTED_ROUTE_ID, model: ROUTED_WIRE_MODEL,
    });
    const intentsAfter = readStoreInvariants([session.sid]).intents;
    expect(intentsAfter.length, 'the commit wrote an approved intent').toBeGreaterThan(intentsBefore.length);
    expect(intentsBefore, 'nothing was approved before the confirming turn').toHaveLength(0);
    // The APPROVED target selection is the durable intent row, not a derived model_state slot: with the
    // target's provider evidence withheld, only an approval names the routed pick.
    expect(intentFor(intentsAfter, session.sid), 'the approved selection is the exact routed target').toMatchObject({
      selection: ROUTED_WIRE_MODEL, selectionKind: 'concrete', routeId: ROUTED_ROUTE_ID, authority: 'ctm-action',
    });

    // ── Cold restore: park through the real API, restart only the harness server, activate to spawn ──
    const stopResp = await page.request.post(`${getBaseURL()}/hook/claude/stop`, {
      data: { ctm_id: session.sid, hook_event_name: 'Stop' },
    });
    expect(stopResp.ok(), `fixture completion hook failed: ${stopResp.status()}`).toBeTruthy();
    const parked = await pollValue(async () => {
      const res = await page.request.post(`${getBaseURL()}/api/sessions/${session.sid}/park`, { data: { reason: 'manual' } });
      if (res.ok()) return { status: res.status(), body: await res.json() };
      const body = await res.json().catch(() => null);
      const protections = Array.isArray(body?.protections) ? body.protections : [];
      // Only the two transient refusals mean "not parkable YET"; anything else fails by name.
      if (res.status() === 409 && protections.length && protections.every((reason) => reason === 'restore' || reason === 'running')) return null;
      throw new Error(`manual park refused: ${res.status()} ${JSON.stringify(body)}`);
    }, (value) => value !== null, 'the running target parks through the real API');
    expect(parked.status).toBe(200);
    expect(parked.body?.alreadyParked, 'a new park, not an already-parked session').not.toBe(true);

    // A genuine cold start on the same data dir: the restored tab is a fresh `claude --resume` spawn.
    await provider.stop();
    await restartServer({ abrupt: true, env: restoreEnv(provider) });
    await provider.start();
    await openCTM(page, { hash: `session=${session.sid}` });
    await switchTab(page, session.sid);
    await waitForTerminalOutput(page, `MODEL_EVIDENCE_READY claude ${session.marker}`, { sessionId: session.sid });
    const restored = await pollValue(
      async () => receiptsFor(session.marker)
        .find((row) => row.body.pid !== source.pid && row.body.pid !== target.pid)?.body || null,
      (value) => value !== null, 'the cold restore writes its own receipt');
    assertWhitelistedReceipt(restored);
    expect(restored.providerThreadId, 'the cold restore resumes the same provider thread').toBe(session.thread);
    expect(restored.processGeneration).toBeGreaterThan(target.processGeneration);
    expect(modelPinFromArgv(restored.argv), 'the persisted route model is replayed on the cold start').toBe(ROUTED_WIRE_MODEL);
    expect(restored.modelExecutionRecipe).toMatchObject({ routeId: ROUTED_ROUTE_ID, wireModelId: ROUTED_WIRE_MODEL });
    const restoredFacts = await pollCanonical(page, session.sid,
      (value) => value.owner?.providerSessionId === session.thread
        && value.owner?.processGeneration === restored.processGeneration,
      'the restored lifetime publishes its own owner');
    expect(restoredFacts.owner.processGeneration, 'the restored owner is the restored generation').toBe(restored.processGeneration);
    const routeAfterRestore = readDomain('session_lead_route', (db) => db.prepare(
      'SELECT route_id, model FROM session_lead_route WHERE ctm_session_id = ?').get(session.sid) || null);
    expect(routeAfterRestore.value).toMatchObject({ route_id: ROUTED_ROUTE_ID, model: ROUTED_WIRE_MODEL });
    // The persisted model after a cold start is proved by the DURABLE APPROVED INTENT (exact selection)
    // plus the route pair above -- not by a model_state slot: the target lifetime withheld its provider
    // model evidence, so `selection`/`resolved` still report the transcript's native identity record.
    const restoredIntents = readStoreInvariants([session.sid]).intents;
    expect(restoredIntents, 'the cold start neither re-approved nor dropped the intent').toEqual(intentsAfter);
    expect(intentFor(restoredIntents, session.sid), 'the approved selection survives the restart as the routed target')
      .toMatchObject({ selection: ROUTED_WIRE_MODEL, selectionKind: 'concrete', routeId: ROUTED_ROUTE_ID });

    const file = testInfo.outputPath('claude-routed-applied.json');
    fs.writeFileSync(file, JSON.stringify({
      requested, source: { pid: source.pid, generation: source.processGeneration, argv: source.argv },
      target: { pid: target.pid, generation: target.processGeneration, argv: target.argv, recipe: target.modelExecutionRecipe },
      restored: { pid: restored.pid, generation: restored.processGeneration, argv: restored.argv, recipe: restored.modelExecutionRecipe },
      route: routeAfterRestore.value, intents: intentsAfter,
    }, null, 2));
    await testInfo.attach('claude-routed-applied.json', { path: file, contentType: 'application/json' });
  }

  test('Claude routed native continuation: cancelling at awaiting_turn restores the native source and commits no route intent', async ({ page }, testInfo) => {
    test.setTimeout(420_000);
    const provider = await startClaudeRoutedProvider();
    try {
      await routedCancelBody(page, testInfo, provider);
    } finally {
      await provider.stop();
    }
  });

  // The cancellation body, for the same port-release reason as the switch body above.
  async function routedCancelBody(page, testInfo, provider) {
    await restartServer({ env: switchEnv(provider) });
    await provider.start();
    await openCTM(page);
    const session = await createFixtureSession(page, {
      thread: crypto.randomUUID(), marker: `RTEX${crypto.randomUUID().slice(0, 6)}`, initial: 'claude-sonnet-5-1',
    });
    const source = receiptsFor(session.marker)[0].body;
    assertWhitelistedReceipt(source);
    // The picker's own snapshot is read from THIS published state, so wait until the source really
    // reports the native initial model alongside its own owner: a snapshot taken mid-publish is what
    // makes the model the recovery assertion compares against ambiguous.
    const initialFacts = await pollCanonical(page, session.sid,
      (facts) => facts.owner?.providerSessionId === session.thread
        && facts.modelState?.selection?.value === 'claude-sonnet-5-1',
      'the native source publishes its initial model and its own owner before the picker opens');
    expect(initialFacts.modelState.selection.value).toBe('claude-sonnet-5-1');
    // Same source-idle declaration as the applied case: without it the picker's request waits out the
    // provider's idle deadline before the target can spawn.
    await declareProviderIdle(page, session.sid, 'source before the cancelled pick');
    const intentsBefore = readStoreInvariants([session.sid]).intents;
    expect(intentsBefore).toEqual([]);

    writeControl(session.sid, {
      thread: session.thread, marker: session.marker, initial: ROUTED_WIRE_MODEL, initialEvidence: false,
    });
    await applyRoutedLeadPick(page, session);
    const awaiting = await pollLeadRequest(page, session.sid,
      (value) => value?.request?.state === 'awaiting_turn',
      'the real controller settles at awaiting_turn before the cancellation');
    expect(JSON.stringify(awaiting.request)).not.toContain('source_harness_unsupported');
    const target = await pollValue(
      async () => receiptsFor(session.marker).find((row) => row.body.pid !== source.pid)?.body || null,
      (value) => value !== null, 'the routed target starts before the cancellation');

    // The recovery spawn must come back as the ORIGINAL native source, so its control file is rewritten
    // BEFORE the DELETE (the recovery launch reads it): same thread, the native model, evidence restored.
    writeControl(session.sid, {
      thread: session.thread, marker: session.marker, initial: 'claude-sonnet-5-1', initialEvidence: true,
    });
    const cancelled = await page.evaluate(async (sid) => {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}/lead-model/request`, { method: 'DELETE' });
      let body = null; try { body = await res.json(); } catch { body = null; }
      return { status: res.status, body };
    }, session.sid);
    expect(cancelled.status).toBe(200);
    expect(cancelled.body?.ok, JSON.stringify(cancelled.body)).toBe(true);
    expect(cancelled.body?.request?.state).toBe('cancelled');

    // The source comes back on the SAME provider thread, launched natively again: the native model, no
    // routed pin, no routed recipe.
    const recovered = await pollRecoveredReceipt(page, session.sid,
      async () => receiptsFor(session.marker)
        .find((row) => row.body.pid !== source.pid && row.body.pid !== target.pid)?.body || null,
      'the cancelled switch restores the source lifetime');
    assertWhitelistedReceipt(recovered);
    expect(recovered.providerThreadId).toBe(session.thread);
    expect(recovered.initialModel, 'the recovered lifetime launches the native source model')
      .toBe('claude-sonnet-5-1');
    expect(modelPinFromArgv(recovered.argv), 'the recovered source carries no routed model pin').not.toBe(ROUTED_WIRE_MODEL);
    expect(recovered.modelExecutionRecipe?.routeId ?? null, 'a native recovery carries no routed recipe')
      .toBeNull();
    expect(readStoreInvariants([session.sid]).intents, 'a cancelled switch commits no intent').toEqual(intentsBefore);
    const route = readDomain('session_lead_route', (db) => db.prepare(
      'SELECT route_id, model FROM session_lead_route WHERE ctm_session_id = ?').get(session.sid) || null);
    expect(route.value, 'a cancelled switch commits no durable lead route').toBeNull();
    const finalRequest = await readLeadRequest(page, session.sid);
    expect(finalRequest.request?.state).toBe('cancelled');

    const file = testInfo.outputPath('claude-routed-cancelled.json');
    fs.writeFileSync(file, JSON.stringify({
      requested: awaiting.request, cancelled: cancelled.body,
      target: { pid: target.pid, generation: target.processGeneration, argv: target.argv },
      recovered: { pid: recovered.pid, generation: recovered.processGeneration, argv: recovered.argv },
      route: route.value, intents: readStoreInvariants([session.sid]).intents,
    }, null, 2));
    await testInfo.attach('claude-routed-cancelled.json', { path: file, contentType: 'application/json' });
  }
});

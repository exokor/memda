'use strict';

const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const { getBaseURL, openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

const PROJECT_ROOT = path.join(__dirname, '..', '..', '..');

async function expectSecretInput(locator) {
  await expect(locator).toHaveAttribute('type', 'password');
  await expect(locator).toHaveAttribute('autocomplete', 'new-password');
  await expect(locator).toHaveAttribute('autocorrect', 'off');
  await expect(locator).toHaveAttribute('autocapitalize', 'off');
  await expect(locator).toHaveAttribute('spellcheck', 'false');
}

async function expectUtilitySearch(locator, ariaLabel) {
  await expect(locator).toHaveAttribute('type', 'search');
  await expect(locator).toHaveAttribute('autocomplete', 'off');
  await expect(locator).toHaveAttribute('autocorrect', 'off');
  await expect(locator).toHaveAttribute('autocapitalize', 'off');
  await expect(locator).toHaveAttribute('spellcheck', 'false');
  if (ariaLabel) await expect(locator).toHaveAttribute('aria-label', ariaLabel);
}

async function expectMachineInput(locator) {
  await expect(locator).toHaveAttribute('autocomplete', 'off');
  await expect(locator).toHaveAttribute('autocorrect', 'off');
  await expect(locator).toHaveAttribute('autocapitalize', 'off');
  await expect(locator).toHaveAttribute('spellcheck', 'false');
}

test.describe('Browser credential autofill hints', () => {
  test('keeps utility search boxes out of browser credential and spelling heuristics', async ({ page }) => {
    await openCTM(page);

    await page.evaluate(() => {
      window.renderModelsSectionTabs([], [], [], {}, {});
    });

    for (const [id, label] of [
      ['recent-search', 'Search recent sessions'],
      ['standup-search-input', 'Search sessions — active and history'],
      ['review-search-input', 'Search in session'],
      ['perm-search', 'Search permission tools'],
      ['pe-prompt-search', 'Search prompts'],
      ['pe-conv-search', 'Search conversations'],
      ['qp-prompt-search', 'Search queued prompts'],
      ['models-search', 'Search providers and models'],
    ]) {
      await expectUtilitySearch(page.locator(`#${id}`), label);
    }
  });

  test('marks CTM setup API secrets as new secrets instead of login passwords', async ({ page }) => {
    await openCTM(page);

    for (const id of [
      'setup-api-key',
      'setup-openai-key',
      'setup-google-key',
      'setup-deepseek-key',
    ]) {
      await expectSecretInput(page.locator(`#${id}`));
    }
  });

  test('marks machine-oriented setup fields as non-dictionary inputs', async ({ page }) => {
    await openCTM(page);

    for (const id of [
      'setup-tls-cert',
      'setup-tls-key',
      'setup-allowed-origins',
      'setup-device-origin',
      'setup-storage-ctm-data-dir',
      'setup-storage-memda-data-dir',
      'setup-hooks-on-idle',
      'setup-hooks-on-busy',
      'setup-hooks-on-waiting',
      'ns-cwd',
      'ns-worktree-name',
      'wt-create-name',
      'wt-create-base',
      'wt-delete-confirm',
      'perm-ai-input',
      'pe-tag-input',
    ]) {
      await expectMachineInput(page.locator(`#${id}`));
    }

    for (const id of [
      'setup-allowed-origins',
      'setup-device-origin',
    ]) {
      await expect(page.locator(`#${id}`)).toHaveAttribute('inputmode', 'url');
    }
  });

  test('marks dynamic provider and Memda token fields as non-login secrets', async ({ page }) => {
    await openCTM(page);

    await page.evaluate(async () => {
      await window.showAddProviderDialog('openai');
    });

    await expectSecretInput(page.locator('#new-provider-key'));
    await expectMachineInput(page.locator('#new-provider-label'));
    await expectMachineInput(page.locator('#new-provider-url'));
    await expect(page.locator('#new-provider-url')).toHaveAttribute('inputmode', 'url');

    const missingAutocomplete = await page.locator('input[type="password"]').evaluateAll((inputs) => {
      return inputs
        .filter((input) => input.getAttribute('autocomplete') !== 'new-password')
        .map((input) => input.id || input.getAttribute('name') || input.outerHTML.slice(0, 80));
    });
    expect(missingAutocomplete).toEqual([]);

    // The chat search field moved out of memda.js into the shared chat-conversation module.
    // `md-skills-search` went with the legacy Skills renderer and `memda-search-filter` with the
    // legacy Memory renderer; neither id exists in public/ any more, so only the chat
    // field remains to assert. The page-wide checks above still cover any password field that returns.
    const chatSource = fs.readFileSync(path.join(PROJECT_ROOT, 'public', 'js', 'memda', 'chat-conversation.js'), 'utf8');
    for (const id of ['md-chat-search']) {
      const index = chatSource.indexOf(`id="${id}"`);
      expect(index, `${id} exists in memda/chat-conversation.js`).toBeGreaterThan(-1);
      const snippet = chatSource.slice(Math.max(0, index - 120), index + 360);
      expect(snippet).toContain('type="search"');
      expect(snippet).toContain('autocomplete="off"');
      expect(snippet).toContain('autocorrect="off"');
      expect(snippet).toContain('autocapitalize="off"');
      expect(snippet).toContain('spellcheck="false"');
    }
  });

  test('keeps mobile search and composers semantically scoped', async ({ page }) => {
    await page.addInitScript(() => {
      window.__CTM_MOBILE_TEST_DISABLE_SW = true;
      window.__CTM_MOBILE_TEST_DISABLE_WS = true;
    });
    await page.route('**/api/auth/me', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ auth: { authenticated: true, isLoopback: true, scopes: ['read', 'respond', 'create'] } }),
    }));
    await page.route('**/api/sessions/standup', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ counts: {}, lanes: [], sessions: [] }),
    }));
    await page.goto(`${getBaseURL()}/m/`, { waitUntil: 'domcontentloaded' });

    await expectUtilitySearch(page.locator('#search-input'));
    await expect(page.locator('#detail-input')).toHaveAttribute('autocomplete', 'off');
    await expect(page.locator('#new-session-prompt')).toHaveAttribute('autocomplete', 'off');
  });
});

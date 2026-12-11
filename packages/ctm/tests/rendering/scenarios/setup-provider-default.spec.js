// @ts-check

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

const providersPayload = {
  default_provider: 'anthropic',
  providers: [
    {
      type: 'anthropic',
      enabled: true,
      has_key: true,
      model: 'claude-3-5-sonnet',
      auth_method: 'api_key',
      status: 'healthy',
    },
    {
      type: 'deepseek',
      enabled: true,
      has_key: true,
      model: 'deepseek-v4-pro',
      auth_method: 'api_key',
      status: 'healthy',
    },
  ],
};

// The Settings "AI" tab is retired in favour of AI Providers: #setup-section-provider (the provider health
// dashboard and the #pcard-* accordion cards) stays in the DOM, hidden and unreachable from the tab bar. The tests below
// keep exercising that markup's accordion and provider-test wiring by showing the section first.
async function showRetiredProviderSection(page) {
  await page.evaluate(() => { document.getElementById('setup-section-provider').style.display = 'block'; });
}

async function routeSetupBase(page, gwsPayload = { accounts: [] }, providersData = providersPayload) {
  await page.route('**/api/settings?**', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({}) });
  });
  await page.route('**/api/setup/status', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        has_api_key: true,
        memda_provider: 'anthropic',
        memda_model: 'claude-3-5-sonnet',
        owner_name: '',
        version: 'test',
      }),
    });
  });
  await page.route('**/api/setup/providers', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(providersData) });
  });
  await page.route('**/api/setup/detect-key?**', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ found: false }) });
  });
  await page.route('**/api/setup/embeddings', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ providers: [], activeProvider: null }) });
  });
  await page.route('**/api/setup/oauth-proxy/status', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ running: false, port: 3458, health: { oauth_token_present: false } }),
    });
  });
  await page.route('**/api/hooks/status?**', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ global: {} }) });
  });
  await page.route('**/api/memda/mcp/integrations', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: [], memdaPort: 4121 }) });
  });
  await page.route(/\/api\/memda\/gws\/accounts(?:\?.*)?$/, async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(gwsPayload) });
  });
}

async function openBackupFixture(page) {
  await routeSetupBase(page);
  const reads = [];
  const deletes = [];
  for (const type of ['ctm', 'brain']) {
    const endpoint = type === 'ctm' ? '/api/backups' : '/api/memda/backups';
    await page.route(new RegExp(endpoint + '(?:/[^?]+)?(?:\\?.*)?$'), async (route) => {
      if (route.request().method() === 'DELETE') {
        deletes.push(new URL(route.request().url()).pathname);
        await route.fulfill({ json: { ok: true } });
        return;
      }
      reads.push(type);
      const data = { backups: Array.from({ length: 18 }, (_, i) => ({
        name: `${type}-${i}.db`, size: 1024, createdAt: '2026-10-04T12:00:00Z',
      })) };
      await route.fulfill({ json: type === 'brain' ? { data } : data });
    });
  }
  await openCTM(page, { hash: 'setup&tab=backups' });
  await expect(page.locator('#backups-body .backup-table')).toHaveCount(2);
  return { reads, deletes };
}

test.describe('Setup backup selection', () => {
  test('backup checkboxes keep scroll and focus without reloading either group', async ({ page }) => {
    const { reads } = await openBackupFixture(page);
    const tables = page.locator('#backups-body .backup-table');
    const scroller = page.locator('#setup-panel .setup-body');
    const initialReads = reads.length;
    for (const group of [0, 1]) {
      const checkbox = tables.nth(group).locator('input[type=checkbox]').nth(13);
      await checkbox.scrollIntoViewIfNeeded();
      await checkbox.focus();
      const scrollBefore = await scroller.evaluate(el => el.scrollTop);
      expect(scrollBefore).toBeGreaterThan(0);
      const original = await checkbox.elementHandle();
      await page.keyboard.press('Space');
      await expect(checkbox).toBeChecked();
      expect(await original.evaluate(el => el.isConnected)).toBe(true);
      await expect(checkbox).toBeFocused();
      expect(await scroller.evaluate(el => el.scrollTop)).toBe(scrollBefore);
      await expect(tables.nth(group).locator('input').first()).toHaveJSProperty('indeterminate', true);
      await page.keyboard.press('Space');
      await expect(checkbox).not.toBeChecked();
      expect(await scroller.evaluate(el => el.scrollTop)).toBe(scrollBefore);
      expect(reads.length).toBe(initialReads);

      const selectAll = tables.nth(group).locator('input').first();
      await selectAll.scrollIntoViewIfNeeded();
      await selectAll.focus();
      const allScrollBefore = await scroller.evaluate(el => el.scrollTop);
      await page.keyboard.press('Space');
      await expect(tables.nth(group).locator('tr.selected')).toHaveCount(18);
      await expect(tables.nth(1 - group).locator('tr.selected')).toHaveCount(0);
      expect(await scroller.evaluate(el => el.scrollTop)).toBe(allScrollBefore);
      await page.keyboard.press('Space');
      await expect(tables.nth(group).locator('tr.selected')).toHaveCount(0);
      expect(reads.length).toBe(initialReads);
    }
  });

  test('batch deletion affects only the selected backups in its named group', async ({ page }) => {
    const { deletes } = await openBackupFixture(page);
    const tables = page.locator('#backups-body .backup-table');
    await tables.nth(0).locator('input').nth(1).check();
    await tables.nth(1).locator('input').nth(1).check();
    const ctmDelete = page.getByRole('button', { name: 'Delete selected CTM backups', exact: true });
    const brainDelete = page.getByRole('button', { name: 'Delete selected Brain backups', exact: true });
    await expect(ctmDelete).toBeVisible();
    await expect(brainDelete).toBeVisible();
    const confirmations = [];
    page.on('dialog', async dialog => {
      confirmations.push(dialog.message());
      await dialog.accept();
    });
    await ctmDelete.click();
    await expect(ctmDelete).toBeHidden();
    expect(deletes).toEqual(['/api/backups/ctm-0.db']);
    expect(confirmations).toEqual(['Delete 1 CTM backup(s)?']);
    await expect(tables.nth(1).locator('input').nth(1)).toBeChecked();
    await brainDelete.click();
    await expect(brainDelete).toBeHidden();
    expect(deletes).toEqual(['/api/backups/ctm-0.db', '/api/memda/backups/brain-0.db']);
    expect(confirmations[1]).toBe('Delete 1 Brain backup(s)?');
  });
});

test.describe('Setup provider default cards', () => {
  test('provider cards remain expandable after setup is initialized more than once', async ({ page }) => {
    test.setTimeout(60000);

    await routeSetupBase(page);

    await openCTM(page);
    await page.evaluate(() => { window.location.hash = '#setup'; });
    await page.waitForSelector('#setup-panel.active');
    await expect(page.locator('#setup-tier-card')).toHaveCount(0);

    await page.evaluate(() => {
      window.SETUP.init();
      window.SETUP.init();
    });
    await showRetiredProviderSection(page);

    const openaiHeader = page.locator('#pcard-openai [data-pcard-header]');
    await openaiHeader.click();
    await expect(openaiHeader).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('#pcard-body-openai')).toBeVisible();
    await expect(page.locator('#pcard-anthropic [data-pcard-header]')).toHaveAttribute('aria-expanded', 'false');

    const googleCard = page.locator('#pcard-google');
    const googleHeader = page.locator('#pcard-google [data-pcard-header]');
    await googleCard.scrollIntoViewIfNeeded();
    await expect(googleHeader).toHaveAttribute('aria-expanded', 'false');
    const box = await googleCard.boundingBox();
    expect(box).toBeTruthy();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height - 8);
    await expect(googleHeader).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('#pcard-body-google')).toBeVisible();
  });

  test('provider test uses the auth method and model selected in the card', async ({ page }) => {
    test.setTimeout(60000);

    await routeSetupBase(page);

    let savedBody = null;
    let testedBody = null;
    await page.route('**/api/setup/save-provider', async (route) => {
      savedBody = route.request().postDataJSON();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, owner_write: 'test' }),
      });
    });
    await page.route('**/api/setup/test-provider', async (route) => {
      testedBody = route.request().postDataJSON();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: false,
          auth_method: testedBody.auth_method,
          error: 'OAuth proxy is not running yet. Save the Anthropic card to start it, then test again.',
        }),
      });
    });

    await openCTM(page);
    await page.evaluate(() => { window.location.hash = '#setup'; });
    await page.waitForSelector('#setup-panel.active');
    await showRetiredProviderSection(page);
    await page.locator('#pcard-body-anthropic').waitFor({ state: 'visible' });

    await page.locator('input[data-auth-radio="anthropic:oauth_proxy"]').check();
    await expect.poll(() => savedBody && savedBody.auth_method).toBe('oauth_proxy');

    await page.locator('button[data-test-provider="anthropic"]').click();
    await expect.poll(() => testedBody && testedBody.auth_method).toBe('oauth_proxy');
    expect(testedBody.model).toBe('claude-3-5-sonnet');
  });

  test('Google Workspace setup separates app verification from account token status', async ({ page }) => {
    test.setTimeout(60000);

    await routeSetupBase(page, {
      accounts: [
        {
          email: 'personal@example.com',
          type: 'google',
          accountKind: 'personal',
          accountLabel: 'Personal',
          accountDescription: 'Personal Google account',
          domain: 'gmail.com',
          isDefault: true,
          tokenValid: true,
          syncMode: 'auto',
          reauthRequired: false,
          authIssue: null,
          lastSync: new Date().toISOString(),
          apis: { calendar: true, gmail: true, drive: true, docs: false, sheets: true, tasks: true },
          connectedServices: ['calendar', 'gmail', 'drive', 'sheets', 'tasks'],
        },
        {
          email: 'work@example.com',
          type: 'google',
          accountKind: 'work',
          accountLabel: 'Work',
          accountDescription: 'Workspace: example.com',
          domain: 'example.com',
          isDefault: false,
          tokenValid: false,
          syncMode: 'paused',
          reauthRequired: true,
          authIssue: 'Google says the saved refresh token expired or was revoked. Reconnect this account; this is separate from OAuth app verification.',
          lastSync: null,
          apis: {},
          connectedServices: [],
        },
      ],
      slack: { connected: false, team: null },
      macosNative: { available: true, calendar: true, email: true },
      gwsInstalled: true,
      gwsVersion: 'gws 0.22.5',
      hasClientSecret: true,
      detectedConfig: {
        source: 'local-helper',
        profileLabel: 'Acme helper',
        configDir: '/opt/acme-ai-helpers',
        projectId: 'acme-gws-cli-skills',
        clientId: '495533767307-example.apps.googleusercontent.com',
        oauthClient: {
          kind: 'workspace-helper',
          label: 'Acme helper OAuth client',
          maskedClientId: '495533767307-...',
          warningKind: 'workspace_helper_client',
          warningTitle: 'Google warning is about the OAuth app',
          warningText: 'If Google shows an app-verification or access-blocked page, that is about the selected OAuth app/profile, not an account problem. Use an organization-approved helper profile for managed accounts.',
        },
      },
    });

    await openCTM(page);
    await page.evaluate(() => { window.location.hash = '#setup'; });
    await page.waitForSelector('#setup-panel.active');
    await page.locator('#setup-panel .setup-tab[data-tab="integrations"]').click();

    await expect(page.locator('[data-gws-oauth-notice="workspace_helper_client"]')).toContainText('Google warning is about the OAuth app');
    await expect(page.locator('[data-gws-oauth-notice="workspace_helper_client"]')).toContainText('not an account problem');
    await expect(page.locator('[data-gws-automation-summary="true"]')).toContainText('1 active');
    await expect(page.locator('[data-gws-automation-summary="true"]')).toContainText('1 paused');
    await expect(page.locator('[data-gws-automation-summary="true"]')).toContainText('Personal + Work');
    await expect(page.locator('#setup-svc-accounts-list')).toContainText('personal@example.com');
    await expect(page.locator('#setup-svc-accounts-list')).toContainText('Personal Google account');
    await expect(page.locator('#setup-svc-accounts-list')).toContainText('Auto-sync on');
    await expect(page.locator('#setup-svc-accounts-list')).toContainText('work@example.com');
    await expect(page.locator('#setup-svc-accounts-list')).toContainText('Workspace: example.com');
    await expect(page.locator('#setup-svc-accounts-list')).toContainText('Sync paused');
    await expect(page.locator('#setup-svc-accounts-list')).toContainText('saved refresh token expired or was revoked');
    await expect(page.locator('#setup-svc-accounts-list button', { hasText: 'Reconnect' })).toBeVisible();
    await expect(page.locator('#setup-svc-matrix')).toContainText('Google: Personal');
  });

  test('organization GWS source form stays inside the connected services card', async ({ page }) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width: 980, height: 720 });

    await routeSetupBase(page, {
      accounts: [],
      slack: { connected: false, team: null },
      macosNative: { available: false, calendar: false, email: false },
      gwsInstalled: true,
      gwsVersion: 'gws 0.22.5',
      hasClientSecret: false,
      detectedConfig: null,
      profiles: [],
    });

    await openCTM(page);
    await page.evaluate(() => { window.location.hash = '#setup'; });
    await page.waitForSelector('#setup-panel.active');
    await page.locator('#setup-panel .setup-tab[data-tab="integrations"]').click();
    // A second .google-profile-form was added (the collapsed "Add OAuth client" details); this test is about the
    // organization source form, the one holding #setup-gws-profile-label.
    const sourceForm = page.locator('.google-profile-form:has(#setup-gws-profile-label)');
    await expect(sourceForm).toBeVisible();

    const metrics = await page.locator('#setup-card-connected-services').evaluate((card) => {
      const cardRect = card.getBoundingClientRect();
      const form = card.querySelector('#setup-gws-profile-label').closest('.google-profile-form');
      const controls = Array.from(form.querySelectorAll('.setup-input, .google-profile-save'));
      const controlRects = controls.map((el) => {
        const rect = el.getBoundingClientRect();
        const styles = getComputedStyle(el);
        return {
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
          backgroundColor: styles.backgroundColor,
          color: styles.color,
          borderColor: styles.borderColor,
        };
      });
      const formStyles = form ? getComputedStyle(form) : null;
      return {
        cardLeft: cardRect.left,
        cardRight: cardRect.right,
        maxControlRight: Math.max(...controlRects.map((r) => r.right)),
        minControlLeft: Math.min(...controlRects.map((r) => r.left)),
        formColumns: formStyles ? formStyles.gridTemplateColumns : '',
        controls: controlRects,
      };
    });

    expect(metrics.maxControlRight, JSON.stringify(metrics)).toBeLessThanOrEqual(metrics.cardRight - 19);
    expect(metrics.minControlLeft, JSON.stringify(metrics)).toBeGreaterThanOrEqual(metrics.cardLeft + 19);
    expect(metrics.formColumns.split(' ').length, JSON.stringify(metrics)).toBe(3);
    for (const control of metrics.controls) {
      expect(control.backgroundColor, JSON.stringify(metrics)).not.toBe('rgb(255, 255, 255)');
      expect(control.color, JSON.stringify(metrics)).not.toBe('rgb(0, 0, 0)');
    }
  });

  test('memory search guides cloud opt-in with benefit details', async ({ page }) => {
    test.setTimeout(60000);

    await routeSetupBase(page);
    await page.route('**/api/setup/embeddings', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          totalMemories: 1240,
          stats: {},
          backfillProgress: null,
          setup: {
            policy: 'local_first',
            status: 'cloud_opt_in_available',
            message: 'A cloud embedding provider is available. Opt in to enable semantic Memory Search.',
            activeModel: null,
            activeProvider: null,
            activeLabel: null,
            selectionSource: 'none',
            localAvailable: false,
            cloudAvailable: true,
            cloudAvailableModel: 'text-embedding-004',
            cloudOptInAvailable: true,
            totalIndexed: 0,
          },
          providers: [
            {
              model: 'text-embedding-004',
              key: 'gemini',
              label: 'Google Gemini',
              desc: '1500 req/min, unlimited',
              cost: 'Free',
              dimensions: 768,
              provider: 'google',
              hasKey: true,
              isActive: false,
              embeddingCount: 0,
              sizeBytes: 0,
            },
          ],
        }),
      });
    });
    let policyPayload = null;
    await page.route('**/api/setup/embeddings/policy', async (route) => {
      policyPayload = route.request().postDataJSON();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, policy: 'cloud_allowed', setup: { status: 'active' } }),
      });
    });

    page.on('dialog', async (dialog) => {
      expect(dialog.message()).toContain('Allow cloud Memory Search');
      await dialog.accept();
    });

    await openCTM(page);
    await page.evaluate(() => { window.location.hash = '#setup&tab=advanced'; });
    await page.waitForSelector('#setup-panel.active');
    await expect(page.locator('#setup-embedding-card')).toContainText('Memory Search is ready to automate');
    await expect(page.locator('#setup-embedding-card')).toContainText('Learn about benefits and ROI');
    await page.locator('#setup-embedding-card summary', { hasText: 'Learn about benefits and ROI' }).click();
    await expect(page.locator('#setup-embedding-card')).toContainText('Finds memories by meaning');
    await page.getByRole('button', { name: /Allow cloud Memory Search/ }).click();
    await expect.poll(() => policyPayload && policyPayload.policy).toBe('cloud_allowed');
  });

  test('memory search shows the remediation for no provider', async ({ page }) => {
    test.setTimeout(60000);

    await routeSetupBase(page);
    await page.route('**/api/setup/embeddings', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          totalMemories: 1240,
          stats: {},
          backfillProgress: null,
          setup: {
            policy: 'local_first',
            status: 'no_provider',
            message: 'x',
            remediation: {
              action: 'configure_embedding_provider',
              message: 'Start Ollama with a supported embedding model, or add a cloud embedding API key and opt in.',
              recommended_local_model: 'nomic-embed-text',
            },
          },
          providers: [],
        }),
      });
    });

    await openCTM(page);
    await page.evaluate(() => { window.location.hash = '#setup&tab=advanced'; });
    await page.waitForSelector('#setup-panel.active');
    await expect(page.locator('#setup-embedding-card')).toContainText('Start Ollama with a supported embedding model, or add a cloud embedding API key and opt in.');
    await expect(page.locator('#setup-embedding-card')).toContainText('ollama pull nomic-embed-text');
  });
});

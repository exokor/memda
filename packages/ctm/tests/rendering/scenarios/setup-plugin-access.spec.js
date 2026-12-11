// @ts-check

const { test, expect } = require('@playwright/test');
const { routeSetupBase } = require('../helpers/setup-route-base');
const { getBaseURL, openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
// The multi-hub page fixtures and the network-access status fixtures live in the shared helper
// (helpers/multi-hub-page.js), which keeps this spec inside the file-size cap.
const {
  NET_STATES, NET_MIGRATION, NET_ENROLLMENT_UNKNOWN, netStatusPayload, stubAccessStatus,
  multiHubJson, multiHubBlock, multiHubBatch, multiHubRecord, stubMultiHubReads, multiHubSettle,
  openDesktopMachines, expectHubModalComputedStyle, expectHubFocusVisible,
} = require('../helpers/multi-hub-page');
installRenderIsolation(test);
// The Access page draws one row per plugin-declared method from the
// `access` descriptors GET /api/setup/network returns, and calls the route each descriptor
// names — no relay-specific markup survives in the page.
const ACCESS_METHOD_ROWS = [
  { pluginId: 'demo', id: 'relay', label: 'Demo relay', order: 40, status: { state: 'not_enrolled', host: 'demo.r.example.com' },
    actions: [
      { id: 'enroll', label: 'Enroll', method: 'POST', path: '/api/plugins/demo/enroll', fields: [{ name: 'code', type: 'secret', label: 'Enrollment code' }] },
      { id: 'rotate', label: 'Rotate secret', method: 'POST', path: '/api/plugins/demo/rotate', fields: [], visibleWhen: 'enrolled' },
    ] },
  { pluginId: 'demo', id: 'status-only', label: 'Status only', order: 50, status: { state: 'enrolled', host: 'only.r.example.com' }, actions: [] },
];

// A rendered row is a closed <details> (re-renders never open or close a card), and
// Playwright's role engine skips content inside a closed <details>, so the row's actions are only
// reachable once the row is open — the same rule setup-network-access.spec.js:14-16 documents.
async function openRow(page, key) {
  const row = page.locator(`#setup-access-methods [data-row-key="${key}"]`);
  if (!(await row.evaluate((el) => el.open))) await row.locator(':scope > summary').click();
  await expect(row).toHaveJSProperty('open', true);
  return row;
}

test.describe('Setup plugin access rows', () => {
  test('renders each descriptor row and drives its declared action route', async ({ page }) => {
    test.setTimeout(60000);
    const posts = [];
    let failing = false;
    await page.route('**/api/plugins/**', async (route) => {
      posts.push({ url: route.request().url(), method: route.request().method(), body: JSON.parse(route.request().postData() || '{}') });
      await route.fulfill({
        status: failing ? 400 : 200,
        contentType: 'application/json',
        body: JSON.stringify(failing ? { code: 'bad_code', error: 'Enrollment code rejected' } : { ok: true }),
      });
    });
    await routeSetupBase(page, { network: { access: ACCESS_METHOD_ROWS } });

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-section-access');

    const row = await openRow(page, 'demo:relay');
    await expect(row.locator('[data-field="label"]')).toHaveText('Demo relay');
    await expect(row.locator('[data-field="state"]')).toHaveText('not enrolled');
    // The host code carries the row's own ' · ' separator, so match on content.
    await expect(row.locator('[data-field="host"]')).toContainText('demo.r.example.com');
    // `visibleWhen: 'enrolled'` is not this row's state, so only one action is drawn.
    await expect(row.getByRole('button')).toHaveCount(1);
    await row.getByRole('button', { name: 'Enroll' }).click();
    const code = row.locator('input[name="code"]');
    await expect(code).toHaveAttribute('type', 'password');
    await expect(code).toHaveAttribute('autocomplete', 'new-password');
    await code.fill('SECRET-123');
    await row.locator('[data-role="action-submit"]').click();
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0]).toEqual({ url: `${getBaseURL()}/api/plugins/demo/enroll`, method: 'POST', body: { code: 'SECRET-123' } });
    // The re-render after the call leaves no secret behind in the page.
    await expect(row.locator('input[name="code"]')).toHaveCount(0);

    // A refused action reports the response's own error in the row's message slot.
    failing = true;
    await row.getByRole('button', { name: 'Enroll' }).click();
    await row.locator('input[name="code"]').fill('EXPIRED');
    await row.locator('[data-role="action-submit"]').click();
    await expect.poll(() => posts.length).toBe(2);
    await expect(row.locator('[data-field="message"]')).toHaveText('Enrollment code rejected');

    // A row that declares no actions renders no controls at all — open, so the 0 is the row's own
    // body rather than a closed <details> the role engine skips.
    const plain = await openRow(page, 'demo:status-only');
    await expect(plain.locator('[data-field="state"]')).toHaveText('enrolled');
    await expect(plain.getByRole('button')).toHaveCount(0);
  });

  test('an out-of-order preview response never confirms input that changed while it was in flight', async ({ page }) => {
    test.setTimeout(60000);
    const calls = [];
    let releaseFirst = null;
    let previewCount = 0;
    let holdNext = false; // set by the test to hold one more preview response open
    let holdRelease = null;
    await page.route('**/api/plugins/**', async (route) => {
      const url = route.request().url();
      calls.push({ url, method: route.request().method(), body: JSON.parse(route.request().postData() || '{}') });
      if (!url.endsWith('/invite-preview')) {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
        return;
      }
      previewCount += 1;
      const body = JSON.stringify({ ok: true, summary: 'preview ' + previewCount, details: [{ label: 'Provider', value: 'https://relay.example.test' }] });
      if (previewCount === 1) {
        // Hold the FIRST preview open until the test releases it, so it lands after the user edits.
        await new Promise((resolve) => { releaseFirst = () => resolve(); });
      }
      if (holdNext) {
        holdNext = false;
        await new Promise((resolve) => { holdRelease = resolve; }); // held until the test has polled past it
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body });
    });
    await routeSetupBase(page, { network: { access: [] } });
    await page.route('**/api/setup/network', (route) => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ access: PREVIEW_ROWS }),
    }));

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-section-access');
    const row = await openRow(page, 'demo:relay-preview');
    await row.locator('button[data-action-id=\"enroll\"]').click();
    await row.locator('input[name="invite"]').fill('CODE-A');
    await row.locator('[data-role="action-submit"]').click();
    await expect.poll(() => calls.length).toBe(1);

    // The user keeps typing while the preview is in flight: that edit invalidates it.
    await row.locator('input[name="invite"]').fill('CODE-B');
    await expect(row.locator('[data-role="action-preview"]')).toBeHidden();
    await expect(row.locator('[data-role="action-submit"]')).toHaveText('Preview');
    // The route handler assigns the resolver while the request is in flight, so wait for it: the call
    // count alone is not a barrier (it rises before the handler reaches the hold).
    await expect.poll(() => typeof releaseFirst).toBe('function');
    releaseFirst();
    // The late response for CODE-A is discarded: the next click is still a PREVIEW of CODE-B, never a
    // mutation confirmed by a response that landed after the edit.
    await row.locator('[data-role="action-submit"]').click();
    await expect.poll(() => calls.length).toBe(2);
    expect(calls[1].body).toEqual({ invite: 'CODE-B' });
    await expect(row.locator('[data-role="action-preview"]')).toContainText('preview 2');
    expect(calls.filter((call) => call.url.endsWith('/enroll')).length).toBe(0, 'no mutation was sent');

    // A POLL while a preview is in flight, with the descriptor's revision changed, must not confirm:
    // the held response belongs to a form the page no longer renders.
    // The preview above is CONFIRMED, so a click here would send the MUTATION (no hold would ever be
    // armed). Edit the invite first: that invalidation makes this click a local PREVIEW again.
    await row.locator('input[name="invite"]').fill('CODE-C');
    await expect(row.locator('[data-role="action-submit"]')).toHaveText('Preview');
    holdNext = true;
    await row.locator('[data-role="action-submit"]').click();
    await expect.poll(() => calls.length).toBe(3);
    expect(calls[2].url).toBe(`${getBaseURL()}/api/plugins/demo/invite-preview`); // never a mutation
    await expect.poll(() => typeof holdRelease).toBe('function'); // the handler is inside the hold
    await page.evaluate((payload) => window.PluginAccess.renderAccessMethods({ access: payload }, {}), [
      { ...PREVIEW_ROWS[0], status: { state: 'enrolled', enabled: false, revision: 9 } },
    ]);
    holdRelease();
    await expect(row.locator('[data-role="action-preview"]')).toBeHidden();
    await expect(row.locator('[data-role="action-submit"]')).toHaveText('Preview');
    expect(calls.filter((call) => call.url.endsWith('/enroll')).length).toBe(0);
  });
});

// The additive action
// descriptor fields — a fixed `body`, `requiresRevision`, and `visibleIf: {field:'enabled',equals}`
// — plus the two invariants that come with them: visibility is one equality (never a predicate) and
// a row without a current integer revision can be read but NOT mutated.
const REVISION_ROWS = [
  { pluginId: 'demo', id: 'relay-rev', label: 'Demo relay', order: 40,
    status: { state: 'enrolled', enabled: true, revision: 7 },
    actions: [
      { id: 'disable', label: 'Turn off', method: 'POST', path: '/api/plugins/demo/enable', body: { enabled: false }, requiresRevision: true, visibleIf: { field: 'enabled', equals: true } },
      { id: 'resume', label: 'Turn on', method: 'POST', path: '/api/plugins/demo/enable', body: { enabled: true }, requiresRevision: true, visibleIf: { field: 'enabled', equals: false } },
      { id: 'enroll', label: 'Enroll', method: 'POST', path: '/api/plugins/demo/enroll', fields: [{ name: 'invite', type: 'secret', label: 'Invitation' }] },
    ] },
];

test.describe('Setup plugin access descriptors', () => {
  test('merges body + revision, hides by enabled equality, and reads instead of writing without a revision', async ({ page }) => {
    test.setTimeout(60000);
    const posts = [];
    let statusReads = 0;
    let rows = REVISION_ROWS;
    await page.route('**/api/plugins/**', async (route) => {
      posts.push({ url: route.request().url(), method: route.request().method(), body: JSON.parse(route.request().postData() || '{}') });
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    });
    await routeSetupBase(page, { network: { access: [] } });
    // Registered after the shared stub, so this handler owns /api/setup/network in this test and
    // can change the payload (and count the reads).
    await page.route('**/api/setup/network', async (route) => {
      statusReads += 1;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ access: rows }) });
    });

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-section-access');

    const row = await openRow(page, 'demo:relay-rev');
    // visibleIf is one equality on `enabled` — `resume` (equals:false) is not drawn while enabled.
    await expect(row.locator('button[data-action-id=\"disable\"]')).toHaveCount(1);
    await expect(row.locator('button[data-action-id=\"resume\"]')).toHaveCount(0);
    await expect(row.getByRole('button')).toHaveCount(2);

    // The body is the descriptor's constants plus the CURRENT integer revision, merged by core's
    // renderer — never a raw field dump.
    await row.locator('button[data-action-id=\"disable\"]').click();
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0].body).toEqual({ enabled: false, revision: 7 });

    // A draft typed into an action form survives a poll-driven re-render, focus included.
    await row.locator('button[data-action-id=\"enroll\"]').click();
    await row.locator('input[name="invite"]').fill('HALF-TYPED');
    await page.evaluate((payload) => window.PluginAccess.renderAccessMethods({ access: payload }, {}), REVISION_ROWS);
    await expect(row.locator('input[name="invite"]')).toHaveValue('HALF-TYPED');
    expect(await row.locator('input[name="invite"]').evaluate((el) => document.activeElement === el)).toBe(true);

    // No current revision: the control says so, sends NO mutation, and asks for a fresh status.
    rows = [{ ...REVISION_ROWS[0], status: { state: 'enrolled', enabled: true } }];
    await page.evaluate((payload) => window.PluginAccess.renderAccessMethods({ access: payload }, {}), rows);
    const disable = row.locator('button[data-action-id=\"disable\"]');
    await expect(disable).toHaveAttribute('data-needs-revision', 'true');
    const postsBefore = posts.length;
    const readsBefore = statusReads;
    await disable.click();
    await expect.poll(() => statusReads).toBeGreaterThan(readsBefore);
    expect(posts.length).toBe(postsBefore);

    // The descriptor rules themselves are bounded and reject conflicts rather than guessing.
    const helpers = await page.evaluate(() => ({
      merged: window.PluginAccess.mergeActionBody({ body: { enabled: false }, requiresRevision: true, fields: [] }, {}, { revision: 7 }),
      conflict: window.PluginAccess.mergeActionBody({ body: { code: 'x' }, fields: [{ name: 'code' }] }, { code: 'y' }, {}),
      revisionConflict: window.PluginAccess.mergeActionBody({ requiresRevision: true, fields: [{ name: 'revision' }] }, {}, { revision: 3 }),
      enabledTrue: window.PluginAccess.actionVisible({ visibleIf: { field: 'enabled', equals: true } }, { enabled: true }),
      enabledFalse: window.PluginAccess.actionVisible({ visibleIf: { field: 'enabled', equals: false } }, { enabled: true }),
      predicate: window.PluginAccess.actionVisible({ visibleIf: { field: 'enabled', equals: true, fn: 'true' } }, { enabled: true }),
      unknownEnabled: window.PluginAccess.actionVisible({ visibleIf: { field: 'enabled', equals: true } }, {}),
    }));
    expect(helpers.merged.body).toEqual({ enabled: false, revision: 7 });
    expect(helpers.conflict.body).toBe(null);
    expect(helpers.conflict.error).toContain('fixed value');
    expect(helpers.revisionConflict.body).toBe(null);
    expect(helpers.enabledTrue).toBe(true);
    expect(helpers.enabledFalse).toBe(false);
    expect(helpers.predicate).toBe(false);
    expect(helpers.unknownEnabled).toBe(false);
  });
});

// The generic two-click preview seam. An action may declare `preview: { method, path }`
// (host-normalized from `previewRoute`), and then the first explicit click READS that local plugin
// route with the current fields + constants, the response is rendered as DATA (never markup), and
// only a second explicit click sends the real mutation — with the current integer revision.
const PREVIEW_ROWS = [
  { pluginId: 'demo', id: 'relay-preview', label: 'Demo relay', order: 40,
    status: { state: 'enrolled', enabled: false, revision: 5 },
    actions: [
      { id: 'enroll', label: 'Enroll', method: 'POST', path: '/api/plugins/demo/enroll',
        preview: { method: 'POST', path: '/api/plugins/demo/invite-preview' },
        fields: [{ name: 'invite', type: 'secret', label: 'Invitation' }], requiresRevision: true },
    ] },
];
const HOSTILE = '<img src=x onerror="window.__pwned=1">';

test.describe('Setup plugin access action preview', () => {
  test('previews locally on the first click, mutates only on the second, and never trusts preview data', async ({ page }) => {
    test.setTimeout(60000);
    const calls = [];
    let previewStatus = 200;
    await page.route('**/api/plugins/**', async (route) => {
      const url = route.request().url();
      calls.push({ url, method: route.request().method(), body: JSON.parse(route.request().postData() || '{}') });
      if (url.endsWith('/invite-preview')) {
        await route.fulfill({
          status: previewStatus,
          contentType: 'application/json',
          body: JSON.stringify(previewStatus === 200
            ? { ok: true, summary: 'Relay at relay.example.test', details: [
              { label: 'Provider', value: 'https://relay.example.test' },
              { label: 'Expires', value: HOSTILE },
            ] }
            : { ok: false, code: 'invite_bad', error: 'That invitation is not valid' }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    });
    await routeSetupBase(page, { network: { access: [] } });
    let rows = PREVIEW_ROWS;
    await page.route('**/api/setup/network', (route) => route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify({ access: rows }),
    }));

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#setup&tab=access`);
    await page.waitForSelector('#setup-section-access');
    const row = await openRow(page, 'demo:relay-preview');
    await row.locator('button[data-action-id=\"enroll\"]').click();

    const form = row.locator('[data-role="action-form"]');
    const submit = row.locator('[data-role="action-submit"]');
    await expect(submit).toHaveText('Preview');
    await row.locator('input[name="invite"]').fill('CODE-1');
    await submit.click();

    // First click: one LOCAL preview read — constants + fields, no revision, no mutation.
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0]).toEqual({ url: `${getBaseURL()}/api/plugins/demo/invite-preview`, method: 'POST', body: { invite: 'CODE-1' } });
    await expect(row.locator('[data-role="action-preview"]')).toContainText('Relay at relay.example.test');
    await expect(row.locator('[data-role="action-preview"]')).toContainText('https://relay.example.test');
    // Preview data is rendered as TEXT: the hostile value injected nothing.
    await expect(row.locator('[data-role="action-preview"]')).toContainText(HOSTILE);
    expect(await row.locator('[data-role="action-preview"] img').count()).toBe(0);
    expect(await page.evaluate(() => window.__pwned === undefined)).toBe(true);
    await expect(submit).toHaveText('Enroll');

    // Editing any input invalidates the preview and its confirmation.
    await row.locator('input[name="invite"]').fill('CODE-1-EDITED');
    await expect(row.locator('[data-role="action-preview"]')).toBeHidden();
    await expect(submit).toHaveText('Preview');
    await submit.click();
    await expect.poll(() => calls.length).toBe(2);
    expect(calls[1].body).toEqual({ invite: 'CODE-1-EDITED' });

    // Second explicit click: the real mutation, with the current integer revision.
    await submit.click();
    await expect.poll(() => calls.length).toBe(3);
    expect(calls[2]).toEqual({ url: `${getBaseURL()}/api/plugins/demo/enroll`, method: 'POST', body: { invite: 'CODE-1-EDITED', revision: 5 } });
    await expect(row.locator('input[name="invite"]')).toHaveCount(0);

    // A refused preview reports the plugin's own bounded message and never confirms. Counts are
    // relative: the calls so far are the first preview, the edited preview and the mutation.
    previewStatus = 400;
    const beforeRefusedPreview = calls.length;
    await row.locator('button[data-action-id=\"enroll\"]').click();
    await row.locator('input[name="invite"]').fill('EXPIRED');
    await row.locator('[data-role="action-submit"]').click();
    await expect.poll(() => calls.length).toBe(beforeRefusedPreview + 1);
    expect(calls[calls.length - 1].url).toBe(`${getBaseURL()}/api/plugins/demo/invite-preview`);
    await expect(row.locator('[data-field="message"]')).toHaveText('That invitation is not valid');
    await expect(row.locator('[data-role="action-preview"]')).toBeHidden();

    // A poll (the page re-renders the descriptors) preserves the preview's DETAIL ROWS and the
    // draft/focus while the action and revision are unchanged; the confirmation survives with them.
    previewStatus = 200;
    const beforePoll = calls.length;
    await row.locator('button[data-action-id=\"enroll\"]').click();
    const invite = row.locator('input[name="invite"]');
    await invite.fill('CODE-POLL');
    await row.locator('[data-role="action-submit"]').click();
    await expect.poll(() => calls.length).toBe(beforePoll + 1);
    // The preview click leaves the BUTTON focused, so the poll's focus claim is only meaningful once
    // the caret is explicitly back in the input.
    await invite.focus();
    await expect(row.locator('[data-role="action-preview"]')).toContainText('https://relay.example.test');
    const polledAt = calls.length;
    await page.evaluate((payload) => window.PluginAccess.renderAccessMethods({ access: payload }, {}), PREVIEW_ROWS);
    await expect(row.locator('[data-role="action-preview"]')).toContainText('Relay at relay.example.test');
    await expect(row.locator('[data-role="action-preview"]')).toContainText('https://relay.example.test');
    await expect(row.locator('[data-role="action-preview"]')).toContainText('Expires');
    await expect(row.locator('input[name="invite"]')).toHaveValue('CODE-POLL');
    expect(await invite.evaluate((el) => document.activeElement === el)).toBe(true);
    // The confirmation survived the poll, so this click is the MUTATION, with the typed value.
    await row.locator('[data-role="action-submit"]').click();
    await expect.poll(() => calls.length).toBe(polledAt + 1);
    expect(calls[calls.length - 1].body).toEqual({ invite: 'CODE-POLL', revision: 5 });

    // Revision guard: without a current integer revision the preview may still read, but no mutation
    // is ever sent — the row asks for a fresh status instead.
    previewStatus = 200;
    rows = [{ ...PREVIEW_ROWS[0], status: { state: 'enrolled', enabled: false } }];
    await page.evaluate((payload) => window.PluginAccess.renderAccessMethods({ access: payload }, {}), rows);
    const before = calls.length;
    await row.locator('button[data-action-id=\"enroll\"]').click();
    await row.locator('input[name="invite"]').fill('CODE-2');
    await row.locator('[data-role="action-submit"]').click();
    await expect.poll(() => calls.length).toBe(before + 1);
    expect(calls[calls.length - 1].url).toBe(`${getBaseURL()}/api/plugins/demo/invite-preview`);
    await row.locator('[data-role="action-submit"]').click();
    await expect(row.locator('[data-field="message"]')).toContainText('current revision');
    expect(calls.some((c, index) => index >= before && c.url.endsWith('/enroll'))).toBe(false);
  });
});

// ── the SHIPPED desktop Machines page and the phone's More section render
// the shared Internet-access fact for every state a hub can report. Only GET /api/access/status is
// stubbed — the real HTML, the real renderer and real UI clicks do the rest, which is the lead's
// manual proof moved onto this file's sanctioned isolated server.
// The eight states are the contract; `migration_required` is the sharp edge (an unreadable policy that
// still carries a stale `connected` connector must read Unknown, never "Another instance owns it").
/** A causal wait on the fact's own current state — no sleep, no elapsed-time verdict. */
async function waitForNetState(page, state) {
  await page.waitForFunction((want) => {
    const node = document.querySelector('[data-net-scope="self"]');
    return !!node && node.getAttribute('data-net-state') === want;
  }, state);
}

test.describe('Machines internet-access fact (shipped surfaces)', () => {
  test('desktop: every hub-reported state renders, and an unreadable policy never claims another instance', async ({ page }) => {
    test.setTimeout(60000);
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    let method = NET_STATES.off;
    await stubAccessStatus(page, () => method);
    await routeSetupBase(page);

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#machines`);

    const self = page.locator('#machines-panel [data-net-scope="self"]');
    for (const name of Object.keys(NET_STATES)) {
      method = NET_STATES[name];
      await page.reload();
      await waitForNetState(page, name);
    }

    // Off is a POLICY fact (enabled === false), and its only offer is this machine's own Access page.
    method = NET_STATES.off;
    await page.reload();
    await waitForNetState(page, 'off');
    await expect(self.locator('a')).toHaveAttribute('href', '#setup&tab=access');
    await expect(self).toContainText('Reach this machine when you are away. Optional.');

    // migration_required: the policy is unreadable, so the stale `connected` connector does NOT make it
    // "Another instance owns it" — it stays Unknown and says what to check.
    method = NET_MIGRATION;
    await page.reload();
    await waitForNetState(page, 'unknown');
    await expect(self).not.toContainText('Another instance');
    await expect(self.locator('[data-net-note]')).toContainText('Internet access needs migration');

    // An unknown enrollment outcome is Unknown too — never Off — with its own actionable sentence.
    method = NET_ENROLLMENT_UNKNOWN;
    await page.reload();
    await waitForNetState(page, 'unknown');
    await expect(self.locator('[data-net-note]')).toContainText('Enrollment may have completed');

    expect(pageErrors).toEqual([]);
  });

  test('phone More: the states arrive on the first load, and Configure opens the desktop Access page', async ({ page }) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width: 393, height: 852 });
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    let method = NET_STATES.connected;
    let statusReads = 0;
    await page.route('**/api/access/status*', (route) => {
      statusReads += 1;
      return route.fulfill({
        status: 200, contentType: 'application/json', body: JSON.stringify(netStatusPayload(method)),
      });
    });
    await routeSetupBase(page);

    // The FIRST More paint fetches the status itself — the operator never has to refresh.
    await page.goto(`${getBaseURL()}/m/#more`, { waitUntil: 'domcontentloaded' });
    await waitForNetState(page, 'connected');
    expect(statusReads).toBeGreaterThan(0);

    const self = page.locator('#more-content [data-net-scope="self"]');
    for (const name of Object.keys(NET_STATES)) {
      method = NET_STATES[name];
      await page.reload();
      await waitForNetState(page, name);
    }

    method = NET_MIGRATION;
    await page.reload();
    await waitForNetState(page, 'unknown');
    await expect(self).not.toContainText('Another instance');

    // The phone's Configure link must leave /m/ for a route the desktop shell actually owns.
    method = NET_STATES.off;
    await page.reload();
    await waitForNetState(page, 'off');
    const configure = self.locator('a');
    await expect(configure).toHaveAttribute('href', '/index.html#setup&tab=access');
    // The phone card is the shared card, so the fact lives in its collapsed
    // Access section — the operator opens it first, exactly as on the desktop.
    const selfAccess = page.locator('#more-content details[data-section="access"]:has([data-net-scope="self"])');
    if (!(await selfAccess.evaluate((el) => el.open))) await selfAccess.locator(':scope > summary').click();
    await configure.click();
    await page.waitForSelector('#setup-section-access');

    expect(pageErrors).toEqual([]);
  });

  test('guided Add machine: ONE code field, Advanced closed until asked, keystrokes kept across a poll', async ({ page }) => {
    test.setTimeout(60000);
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await stubAccessStatus(page, () => NET_STATES.connected);
    await routeSetupBase(page);

    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#machines`);
    await page.locator('#machines-panel .machines-page-actions button.mpc-primary').click();

    // The guided default collects the ONE code the other machine shows; the
    // ctmpair1: connection string and its code/address trio sit under Advanced, closed until asked.
    const guided = page.locator('#machine-join-code');
    await expect(guided).toBeVisible();
    await expect(page.locator('#machine-pair-input')).toBeHidden();
    await expect(page.locator('#machine-pair-code')).toBeHidden();
    await expect(page.locator('#machine-pair-url')).toBeHidden();
    await expect(page.locator('#machine-add-confirm')).toBeDisabled();

    await guided.pressSequentially('ABCDEFGHJKLM');
    // A poll re-renders the panel; the dialog is mounted on the document body, so real keystrokes
    // survive it (the operator never retypes).
    await page.evaluate(() => loadMachinesPanel());
    await expect(guided).toHaveValue('ABCD-EFGH-JKLM');

    await page.locator('#machine-advanced > summary').click();
    await expect(page.locator('#machine-advanced')).toHaveAttribute('open', '');
    await expect(page.locator('#machine-pair-input')).toBeVisible();
    await expect(page.locator('#machine-pair-url')).toBeVisible();

    // Phone parity: the same ONE guided field and the same closed Advanced, with 44px actions.
    await page.setViewportSize({ width: 393, height: 852 });
    await page.goto(`${getBaseURL()}/m/#more`, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-machine-add]').click();
    await expect(page.locator('#mp-join-code')).toBeVisible();
    await expect(page.locator('#mp-pair-input')).toBeHidden();
    await expect(page.locator('#mp-pair-code')).toBeHidden();
    await expect(page.locator('#mp-add-confirm')).toBeDisabled();
    const confirmBox = await page.locator('#mp-add-confirm').boundingBox();
    expect(confirmBox).not.toBeNull();
    expect(confirmBox.height).toBeGreaterThanOrEqual(44);
    await page.locator('#mp-advanced > summary').click();
    await expect(page.locator('#mp-advanced')).toHaveAttribute('open', '');
    await expect(page.locator('#mp-pair-input')).toBeVisible();
    await expect(page.locator('#mp-pair-url')).toBeVisible();

    expect(pageErrors).toEqual([]);
  });

  // The browser
  // proof for the step list. The whole Add-a-machine run — the busy state, the five-step
  // list, the poll of GET /api/machines/pair/attempt, the double-submit guard — into the ONE shared
  // flow public/js/machine-access-shared.js, wired by public/js/app/machines-page.js (desktop) and
  // public/m/machines.js (phone). A vm test can prove the presenter; only a real browser proves the
  // wiring, the ids and what the operator actually sees while a pair is in flight.
  test('Add machine shows its steps while the pair is in flight (desktop + phone)', async ({ page }) => {
    test.setTimeout(60000);
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await stubAccessStatus(page, () => NET_STATES.connected);
    await routeSetupBase(page);

    // The POST is HELD so the run is observable, and the poll answers from a scripted phase sequence
    // in the exact snapshot shape lib/machine-pair-attempts.js serves (a pure read: the live phase, the
    // five steps and the bound still ahead). The host is a fake name on purpose — no real address.
    const STEP_IDS = ['read', 'reach', 'join', 'save', 'announce'];
    // Each phase answers two polls (~1 s), so a loaded host cannot step past a phase between reads.
    const PHASES = ['reach', 'reach', 'join', 'join', 'announce'];
    const HOST = 'box.example.test:6481';
    const snapshot = (phase, attemptId) => {
      // The phase IS one of the five step ids, so its position in the list is the split point.
      const at = STEP_IDS.indexOf(phase);
      return {
        ok: true, attemptId, phase, state: 'running',
        steps: STEP_IDS.map((id, index) => {
          const status = index < at ? 'done' : (index === at ? 'active' : 'pending');
          return id === 'reach' ? { id, status, host: HOST, index: 1, total: 1 } : { id, status };
        }),
        startedAt: Date.now(), elapsedMs: 0, remainingBoundMs: 12000, outcome: null, directory: null,
      };
    };
    // ONE valid connection string, built the way the pool unit tests build one: machine-pool-shared.js's
    // own container (a `ctmpair1:` prefix + base64url JSON) is the only thing the client will redeem.
    const pairingString = `ctmpair1:${Buffer.from(JSON.stringify({
      v: 1, i: 'box-a', n: 'Box A', u: [`https://${HOST}`], c: 'BCDFGHJK',
    }), 'utf8').toString('base64url')}`;

    const pair = { posts: 0, body: null, attempts: 0, attemptIds: [], holdMs: 4000 };
    // Regexes, not globs: the desktop page appends its own `?token=…` to every URL while the phone's
    // authenticated transport does not, so a pattern anchored on either form alone misses one surface —
    // and `/api/machines/pair` must never swallow `/api/machines/pair/attempt`, whose path continues
    // past `pair`.
    await page.route(/\/api\/machines\/pair(\?|$)/, async (route) => {
      pair.posts += 1;
      pair.body = JSON.parse(route.request().postData() || '{}');
      await new Promise((resolve) => setTimeout(resolve, pair.holdMs));
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, machine: { instanceId: 'box-a', url: `https://${HOST}`, urls: [] }, directory: { state: 'ok' } }),
      });
    });
    await page.route(/\/api\/machines\/pair\/attempt\?/, async (route) => {
      pair.attempts += 1;
      const id = new URL(route.request().url()).searchParams.get('id');
      pair.attemptIds.push(id);
      const phase = PHASES[Math.min(pair.attempts - 1, PHASES.length - 1)];
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(snapshot(phase, id)) });
    });

    // ── desktop ──────────────────────────────────────────────────────────────────────────────────
    await openCTM(page);
    await page.goto(`${getBaseURL()}/index.html#machines`);
    await page.locator('#machines-panel .machines-page-actions button.mpc-primary').click();
    // The guided field is the code the other machine shows, and it accepts a pasted
    // ctmpair1: string unchanged (public/js/machine-join-pool.js decides what the typed value means).
    await page.locator('#machine-join-code').fill(pairingString);

    const confirm = page.locator('#machine-add-confirm');
    await expect(confirm).toBeEnabled();
    const progress = page.locator('#machine-pair-progress');
    const step = (id) => page.locator(`#machine-pair-progress li[data-step="${id}"]`);

    await confirm.click();
    // The run paints inside the click itself. These are ONE-SHOT reads, not retrying matchers, so
    // they prove the paint landed synchronously — i.e. well inside the 300 ms budget.
    expect(await progress.isVisible()).toBe(true);
    expect(await confirm.isDisabled()).toBe(true);
    expect(await confirm.textContent()).toBe('Adding…');
    expect(await step('read').getAttribute('data-step-status')).toBe('active');

    // The poll's own snapshots advance the list: reach names the candidate, then join takes over.
    await expect(step('reach')).toHaveAttribute('data-step-status', 'active');
    await expect(step('reach')).toContainText(HOST);
    await expect(step('join')).toHaveAttribute('data-step-status', 'active');

    // A second click while the run is in flight never opens a second POST.
    await confirm.click({ force: true }).catch(() => {});
    expect(pair.posts).toBe(1);

    // The POST resolves → the dialog closes and the page says so in its own words.
    await expect(page.locator('#toast-container')).toContainText('Machine added.');
    await expect(page.locator('#machine-pair-input')).toHaveCount(0);
    expect(pair.posts).toBe(1);
    expect(pair.attempts).toBeGreaterThan(0);
    expect(pair.attemptIds.every((id) => id === pair.body.attemptId)).toBe(true);

    // ── phone ────────────────────────────────────────────────────────────────────────────────────
    pair.posts = 0; pair.body = null; pair.attempts = 0; pair.attemptIds = [];
    await page.setViewportSize({ width: 393, height: 852 });
    await page.goto(`${getBaseURL()}/m/#more`, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-machine-add]').click();
    await page.locator('#mp-join-code').fill(pairingString);

    const mpConfirm = page.locator('#mp-add-confirm');
    await expect(mpConfirm).toBeEnabled();
    // The mobile floor: the busy state never shrinks the action below a 44 px target.
    const confirmBox = await mpConfirm.boundingBox();
    expect(confirmBox).not.toBeNull();
    expect(confirmBox.height).toBeGreaterThanOrEqual(44);
    const mpProgress = page.locator('#mp-pair-progress');
    const mpStep = (id) => page.locator(`#mp-pair-progress li[data-step="${id}"]`);

    await mpConfirm.click();
    expect(await mpProgress.isVisible()).toBe(true);
    expect(await mpConfirm.isDisabled()).toBe(true);
    expect(await mpConfirm.textContent()).toBe('Adding…');
    expect(await mpStep('read').getAttribute('data-step-status')).toBe('active');

    await expect(mpStep('reach')).toHaveAttribute('data-step-status', 'active');
    await expect(mpStep('reach')).toContainText(HOST);
    await expect(mpStep('join')).toHaveAttribute('data-step-status', 'active');

    await mpConfirm.click({ force: true }).catch(() => {});
    expect(pair.posts).toBe(1);

    await expect(page.locator('#app-toast')).toHaveText('Machine added.');
    await expect(page.locator('#mp-pair-input')).toHaveCount(0);
    expect(pair.posts).toBe(1);
    expect(pair.attemptIds.every((id) => id === pair.body.attemptId)).toBe(true);

    expect(pageErrors).toEqual([]);
  });
});

test.describe('Multi-hub Machines controls (shipped desktop + phone surfaces)', () => {
  test('desktop: Promote on a box previews, traps Tab, restores focus, sends ONE stable PUT and stays Pending until the target reports readiness', async ({ page }, testInfo) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width: 1280, height: 800 });
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    let batch = multiHubBatch();
    const trace = await stubMultiHubReads(page, { batch: () => batch });
    let commits = 0;
    let lastRequestId = '';
    let holdOperations = true;
    let releaseOperations = () => {};
    const heldOperationReads = [];

    await page.route(/\/api\/machines\/box-b\/hub-role\/preflight/, (route) => {
      multiHubRecord(trace, route);
      return route.fulfill(multiHubJson({
        ok: true,
        preflightId: 'pf-desktop-1',
        setupRequired: false,
        channel: { kind: 'self' },
        effects: { activeViewers: 2, pendingRequests: 1, alternateHubs: [{ instanceId: 'hub-2', label: 'hub-2' }], coordinatorBlockers: [], effectsUnknown: false },
      }));
    });
    await page.route(/\/api\/machines\/box-b\/hub-role(\?|$)/, (route) => {
      const row = multiHubRecord(trace, route);
      commits += 1;
      lastRequestId = String((row.body && row.body.requestId) || '');
      return route.fulfill(multiHubJson({ ok: true, operation: { requestId: lastRequestId, state: 'promoting' }, role: { enabled: true, revision: 4 } }, 202));
    });
    await page.route(/\/api\/machines\/box-b\/hub-role\/operations\//, async (route) => {
      multiHubRecord(trace, route);
      heldOperationReads.push(new URL(route.request().url()).pathname);
      if (holdOperations) await new Promise((resolve) => { releaseOperations = resolve; });
      await route.fulfill(multiHubJson({ ok: true, operation: { requestId: lastRequestId, state: 'ready' } }));
    });

    await openDesktopMachines(page);
    const panel = page.locator('#machines-panel');

    // The batch fixture feeds every card: no per-card request is ever made.
    expect(trace.filter((row) => /^\/api\/machines\/[^/]+/.test(row.path))).toEqual([]);

    // Readiness is the presenter's own verdict, per card, in plain words, and a
    // FRESH observed proof is the only Ready. The internal state words never reach the face.
    const pill = (id) => panel.locator(`.machine-page-card[data-machine-id="${id}"] .machine-hub-role .machine-hub-pill`);
    const roleSentence = (id) => panel.locator(`.machine-page-card[data-machine-id="${id}"] .mpc-role`);
    await expect(pill('box-a')).toHaveText('Ready');
    await expect(pill('box-b')).toHaveText('Not heard from yet');
    await expect(pill('box-stale')).toHaveText(/^Not heard from in \d+m$/);
    // An older build carries no status sentence of its own — the ROLE sentence is where that shows —
    // and its Details rows are still the place the raw proof is readable.
    await expect(pill('box-old')).toHaveCount(0);
    await expect(pill('legacy-1')).toHaveCount(0);
    await expect(roleSentence('box-old')).toHaveText('Box (older version — update to change its role)');
    await expect(roleSentence('legacy-1')).toHaveText('Box (older version — update to change its role)');
    // box-a is the population assignment's SECOND coordinator — the backup; hub-1 (this Mac) is the
    // coordinator. Every card states its own role in the same words the view model computes.
    await expect(roleSentence('box-a')).toHaveText('Backup — keeps a copy, ready to take over');
    await expect(panel.locator('.machine-page-card.machine-page-self .mpc-role'))
      .toHaveText('Coordinator — phones and away machines connect here');
    // A missing capability and a missing block are DIFFERENT facts, not one label.
    await expect(panel.locator('.machine-page-card[data-machine-id="box-old"] .machine-hub-reason')).toContainText('hub-role-v1');
    await expect(panel.locator('.machine-page-card[data-machine-id="legacy-1"] .machine-hub-reason')).toContainText('no hub-role block');
    // The revision left the face and is readable in the card's Details rows.
    await expect(panel.locator('.machine-page-card[data-machine-id="box-a"] .machine-hub-details')).toContainText('Revision');
    await expect(panel.locator('.machine-page-card[data-machine-id="box-a"]')).not.toContainText(/\brev \d+\b/);

    // The page-level "Fleet traffic setup" toolbar is GONE — its form is the ONE
    // collapsed Fleet settings section after the last card. The count is the absence proof.
    await expect(panel.locator('.machine-hub-setup-host')).toHaveCount(0);
    const fleet = panel.locator('[data-fleet-settings]');
    await expect(fleet.locator(':scope > summary')).toContainText('Fleet settings');
    if (!(await fleet.evaluate((el) => el.open))) await fleet.locator(':scope > summary').click();
    await expect(fleet).toHaveAttribute('open', '');
    // The coordinators line names NAMES — the "enabled access hubs" count is not rendered at all.
    await expect(fleet.locator('[data-fleet-coordinators]')).toHaveText('Main machine: This Mac · Backup: box-a');
    await expect(fleet).not.toContainText('enabled access hubs');
    // The pool id appears ONLY under [data-technical], never in the section's visible text.
    await expect(fleet.locator('[data-technical]')).toContainText('abcdefghijkl');
    expect(await fleet.evaluate((el) => {
      const clone = el.cloneNode(true);
      for (const node of clone.querySelectorAll('[data-technical]')) node.remove();
      return clone.textContent;
    })).not.toContain('abcdefghijkl');

    // ── Promote on the box: the dialog, the inert Confirm, the real focus trap ──────────────────
    const roleButton = panel.locator('.machine-page-card[data-machine-id="box-b"] [data-machine-hub-action="role"]');
    await expect(roleButton).toHaveText(/^Make access hub — /);
    await roleButton.click();
    await expect(page.locator('[data-machine-hub-dialog="role-box-b"]')).toBeVisible();
    await expect(page.locator('#machine-hub-dialog-title')).toHaveText('Promote box-b to hub');
    // The OPEN dialog is really styled by the shared chain — computed values, not presence.
    await expectHubModalComputedStyle(page, { phone: false });
    // Confirm is never a bare `disabled` button (that swallows the click with no feedback) — it
    // stays in the DOM, announces itself inert, and explains itself via the status line it describes.
    const confirm = page.locator('#machine-hub-action-confirm');
    await expect(confirm).toHaveAttribute('aria-disabled', 'true');
    await expect(confirm).toHaveAttribute('aria-describedby', 'machine-hub-dialog-status');
    await expect(confirm).not.toHaveAttribute('disabled');
    await expect(page.locator('#machine-hub-dialog-status')).toHaveText('Nothing has been sent yet — preview first.');
    // EVERY history radio is a stop, in visual order, so the trap opens
    // on the first one rather than only on the selected one.
    await expect(page.locator('#machine-hub-field-history-existing')).toBeFocused();

    // A DISABLED control is SKIPPED, not parked on twice, so the trap's cycle is six stops
    // (three radios + three enabled actions; Confirm is not one of them yet) and Shift+Tab from the
    // first stop wraps back to Cancel.
    // The extra-copy acknowledgement row is HIDDEN while On demand is selected — a hidden
    // control is not focusable, so it is not a stop either (it joins the cycle when Offline is picked).
    const cycle = [];
    for (let step = 0; step < 6; step += 1) {
      await page.keyboard.press('Tab');
      cycle.push(await page.evaluate(() => (document.activeElement && document.activeElement.id) || ''));
    }
    expect(cycle).toEqual([
      'machine-hub-field-history-on-demand',
      'machine-hub-field-history-offline',
      'machine-hub-action-preflight',
      'machine-hub-action-reload',
      'machine-hub-action-cancel',
      'machine-hub-field-history-existing',
    ]);
    expect(cycle).not.toContain('machine-hub-action-confirm');
    expect(await page.evaluate(() => !!(document.activeElement && document.activeElement.closest('[data-machine-hub-dialog]')))).toBe(true);
    await page.keyboard.press('Shift+Tab');
    expect(await page.evaluate(() => (document.activeElement && document.activeElement.id) || '')).toBe('machine-hub-action-cancel');
    // A KEYBOARD-focused control in the modal is painted with the shared focus ring.
    await expectHubFocusVisible(page);

    await page.keyboard.press('Escape');
    await expect(page.locator('[data-machine-hub-dialog]')).toHaveCount(0);
    await expect(roleButton).toBeFocused();

    // ── Reopen: Preview first, then the ONE PUT — and the preview itself is RENDERED ─────────────
    await roleButton.click();
    await page.locator('#machine-hub-action-preflight').click();
    await expect.poll(() => trace.filter((row) => row.path === '/api/machines/box-b/hub-role/preflight').length).toBe(1);
    const preflight = trace.find((row) => row.path === '/api/machines/box-b/hub-role/preflight');
    expect(preflight.method).toBe('POST');
    expect(preflight.body).toEqual({ enabled: true, historyMode: 'on-demand', expectedRevision: 3 });
    await expect(page.locator('#machine-hub-dialog-status')).toHaveText('Previewed — confirm to apply, or reload to re-read the facts.');
    await expect(confirm).toHaveAttribute('aria-disabled', 'false');
    // …and an ENABLED Confirm is part of the same Tab cycle: the skip above is about DISABLED controls.
    // Seven Tabs from any point inside the trap visit all seven stops (3 radios + 4 actions) exactly once.
    expect(await page.evaluate(() => !!(document.activeElement && document.activeElement.closest('[data-machine-hub-dialog]')))).toBe(true);
    const enabledCycle = [];
    for (let step = 0; step < 7; step += 1) {
      await page.keyboard.press('Tab');
      enabledCycle.push(await page.evaluate(() => (document.activeElement && document.activeElement.id) || ''));
    }
    expect(enabledCycle).toContain('machine-hub-action-confirm');
    expect(new Set(enabledCycle).size).toBe(7);

    // The modal is inside the viewport at 1280x800, and the page never scrolls sideways.
    const modalBox = await page.locator('.machine-hub-modal-card').boundingBox();
    expect(modalBox).not.toBeNull();
    expect(modalBox.x).toBeGreaterThanOrEqual(0);
    expect(modalBox.x + modalBox.width).toBeLessThanOrEqual(1280);
    expect(modalBox.y).toBeGreaterThanOrEqual(0);
    expect(modalBox.y + modalBox.height).toBeLessThanOrEqual(800);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const shot = testInfo.outputPath('multi-hub-promote-preview-desktop.png');
    await page.locator('.machine-hub-modal').screenshot({ path: shot });
    await testInfo.attach('multi-hub-promote-preview-desktop.png', { path: shot, contentType: 'image/png' });

    // ── Confirm: ONE PUT, the CAS body, and a 202 that is PENDING — never Ready ─────────────────
    await confirm.click();
    await expect.poll(() => commits).toBe(1);
    const commit = trace.find((row) => row.method === 'PUT');
    expect(commit.path).toBe('/api/machines/box-b/hub-role');
    expect(commit.body.preflightId).toBe('pf-desktop-1');
    expect(commit.body.expectedRevision).toBe(3);
    expect(typeof commit.body.requestId).toBe('string');
    expect(commit.body.requestId.length).toBeGreaterThan(0);
    await expect(page.locator('#machine-hub-dialog-status')).toContainText('Saved — box-b is now a hub.');
    await expect(pill('box-b')).not.toHaveText('Ready');
    // The operation read the 202 allows is the SAME request id — stable across the write and the read.
    await expect.poll(() => heldOperationReads.length).toBe(1);
    expect(heldOperationReads[0]).toBe(`/api/machines/box-b/hub-role/operations/${commit.body.requestId}`);

    // The target's own read is what turns the operation Ready; the card still is not.
    holdOperations = false;
    releaseOperations();
    await expect(page.locator('#machine-hub-dialog-status')).toHaveText(/Operation Ready/);
    await expect(pill('box-b')).not.toHaveText('Ready');
    // The ONLY path to a Ready CARD is the target's own observation arriving in the batch read.
    const refreshed = multiHubBatch();
    refreshed.machines.find((row) => row.instanceId === 'box-b').hub = multiHubBlock({ revision: 4 });
    batch = refreshed;
    await page.evaluate(() => loadMachinesPanel());
    await expect(pill('box-b')).toHaveText('Ready');
    expect(pageErrors).toEqual([]);
  });

  test('desktop: a refused preview renders the target\'s own failure and a token-free settings link, and never enables Confirm', async ({ page }) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width: 1280, height: 800 });
    const trace = await stubMultiHubReads(page);
    await page.route(/\/api\/machines\/box-b\/hub-role\/preflight/, (route) => {
      multiHubRecord(trace, route);
      return route.fulfill(multiHubJson({
        ok: false,
        code: 'owner_channel_required',
        settingsUrl: `${getBaseURL()}/setup?token=stolen`,
      }, 403));
    });

    await openDesktopMachines(page);
    await page.locator('#machines-panel .machine-page-card[data-machine-id="box-b"] [data-machine-hub-action="role"]').click();
    await page.locator('#machine-hub-action-preflight').click();
    await expect.poll(() => trace.filter((row) => row.path.endsWith('/hub-role/preflight')).length).toBe(1);
    await expect(page.locator('#machine-hub-action-confirm')).toHaveAttribute('aria-disabled', 'true');
    await expect(page.locator('#machine-hub-dialog-status')).toContainText('Owner channel unavailable');
    // The refusal is rendered with the target's own next step, and the link carries no credential.
    const roleDialog = page.locator('[data-machine-hub-dialog="role-box-b"]');
    const settings = roleDialog.getByRole('link', { name: "Open this machine's settings" });
    await expect(settings).toHaveText("Open this machine's settings");
    await expect(settings).toHaveAttribute('href', `${getBaseURL()}/setup#machines`);
    expect(await roleDialog.innerHTML()).not.toContain('token=');
    // Nothing was committed by a refused preview.
    expect(trace.filter((row) => row.method === 'PUT')).toEqual([]);
  });

  test('desktop: a stale 409 is REFUSED visibly — exactly one PUT, no automatic re-preview, and a new preview mints a new commit id', async ({ page }) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width: 1280, height: 800 });
    const trace = await stubMultiHubReads(page);
    let commits = 0;
    let preflights = 0;
    await page.route(/\/api\/machines\/box-b\/hub-role\/preflight/, (route) => {
      preflights += 1;
      multiHubRecord(trace, route);
      return route.fulfill(multiHubJson({ ok: true, preflightId: `pf-stale-${preflights}`, effects: {}, channel: { kind: 'self' } }));
    });
    await page.route(/\/api\/machines\/box-b\/hub-role(\?|$)/, (route) => {
      commits += 1;
      multiHubRecord(trace, route);
      // The FIRST commit is refused stale; the SECOND (after a fresh Preview) is accepted.
      if (commits === 1) return route.fulfill(multiHubJson({ ok: false, code: 'preflight_stale' }, 409));
      const row = trace[trace.length - 1];
      return route.fulfill(multiHubJson({
        ok: true,
        operation: { requestId: String((row.body && row.body.requestId) || ''), state: 'promoting' },
        role: { enabled: true, revision: 4 },
      }, 202));
    });
    await page.route(/\/api\/machines\/box-b\/hub-role\/operations\//, (route) => {
      multiHubRecord(trace, route);
      return route.fulfill(multiHubJson({ ok: true, operation: { requestId: 'pf-stale-2', state: 'promoting' } }));
    });

    await openDesktopMachines(page);
    await page.locator('#machines-panel .machine-page-card[data-machine-id="box-b"] [data-machine-hub-action="role"]').click();
    const confirm = page.locator('#machine-hub-action-confirm');
    await page.locator('#machine-hub-action-preflight').click();
    await expect.poll(() => preflights).toBe(1);
    // A causal barrier: the preview is CONFIRMED (its own status text) before the commit is asked for.
    await expect(page.locator('#machine-hub-dialog-status')).toHaveText('Previewed — confirm to apply, or reload to re-read the facts.');
    await confirm.click();
    // The stale answer is SHOWN as a refusal (not laundered into an identical "Previewed" line),
    // exactly ONE preflight has been sent, and Confirm is inert until the user previews again.
    await expect(page.locator('#machine-hub-dialog-status')).toHaveText(
      'This preview expired or the facts changed. Click Preview again — nothing was changed.');
    expect(preflights).toBe(1);
    expect(commits).toBe(1);
    await expect(confirm).toHaveAttribute('aria-disabled', 'true');
    expect(trace.filter((row) => row.path.indexOf('/hub-role') !== -1 && row.method !== 'GET').map((row) => row.method)).toEqual(['POST', 'PUT']);

    // A NEW preview mints a NEW commit id, so the second Confirm is a new intent — never a replay of
    // the first — and the 202 now shows the unmistakable saved line.
    await page.locator('#machine-hub-action-preflight').click();
    await expect.poll(() => preflights).toBe(2);
    await expect(confirm).toHaveAttribute('aria-disabled', 'false');
    await confirm.click();
    await expect.poll(() => commits).toBe(2);
    await expect(page.locator('#machine-hub-dialog-status')).toContainText('Saved — box-b is now a hub.');
    expect(trace.filter((row) => row.path.indexOf('/hub-role') !== -1 && row.method !== 'GET').map((row) => row.method)).toEqual(['POST', 'PUT', 'POST', 'PUT']);
    const puts = trace.filter((row) => row.method === 'PUT');
    expect(puts.length).toBe(2);
    expect(puts[0].body.requestId).not.toBe(puts[1].body.requestId);
    // The stale refusal never auto-committed: the two PUTs are separated by an explicit Preview click.
    const stalePutAt = trace.findIndex((row) => row.method === 'PUT');
    const reloadAt = trace.findIndex((row, index) => index > stalePutAt && row.path === '/api/machines');
    const secondPreflightAt = trace.findIndex((row, index) => index > stalePutAt && row.method === 'POST');
    expect(reloadAt).toBeGreaterThan(stalePutAt);
    expect(secondPreflightAt).toBeGreaterThan(reloadAt);
  });

  test('desktop: an aborted commit reads the operation it already owns — no second intent, and only a user action mutates again', async ({ page }) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width: 1280, height: 800 });
    const trace = await stubMultiHubReads(page);
    let commits = 0;
    let intentRequestId = '';
    const operationReads = [];
    await page.route(/\/api\/machines\/box-b\/hub-role\/preflight/, (route) => {
      multiHubRecord(trace, route);
      return route.fulfill(multiHubJson({ ok: true, preflightId: 'pf-ambiguous-1', effects: {}, channel: { kind: 'self' } }));
    });
    await page.route(/\/api\/machines\/box-b\/hub-role(\?|$)/, (route) => {
      commits += 1;
      const row = multiHubRecord(trace, route);
      intentRequestId = String((row.body && row.body.requestId) || '');
      // An aborted PUT proves NOTHING about the target: no status, no business code.
      return route.abort('failed');
    });
    await page.route(/\/api\/machines\/box-b\/hub-role\/operations\//, (route) => {
      operationReads.push(new URL(route.request().url()).pathname);
      multiHubRecord(trace, route);
      return route.fulfill(multiHubJson({ ok: true, operation: { requestId: intentRequestId, state: 'degraded', reason: 'no shared memory home' } }));
    });

    await openDesktopMachines(page);
    await page.locator('#machines-panel .machine-page-card[data-machine-id="box-b"] [data-machine-hub-action="role"]').click();
    await page.locator('#machine-hub-action-preflight').click();
    // The preview must have ANSWERED before Confirm can send anything at all.
    await expect(page.locator('#machine-hub-dialog-status')).toHaveText('Previewed — confirm to apply, or reload to re-read the facts.');
    await page.locator('#machine-hub-action-confirm').click();
    await expect.poll(() => operationReads.length).toBe(1);
    expect(commits).toBe(1);
    expect(operationReads[0]).toBe(`/api/machines/box-b/hub-role/operations/${intentRequestId}`);
    await expect(page.locator('#machine-hub-dialog-status')).toContainText('nothing was sent twice');
    // A later page cadence is NOT a mutation: only the operation read repeats, and it repeats the SAME id.
    await page.evaluate(() => loadMachinesPanel());
    await expect.poll(() => operationReads.length).toBeGreaterThan(1);
    expect(commits).toBe(1);
    expect(operationReads.every((path) => path.endsWith(intentRequestId))).toBe(true);
    expect(trace.filter((row) => row.method === 'PUT').length).toBe(1);
  });

  test('desktop: Fleet settings writes the SAME assignment to this machine and to every member it can dial, and never the responsibility routes', async ({ page }) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width: 1280, height: 800 });
    // Apply forwards over the OWNER CHANNEL — the rule is `fleetSettingsTargets`
    // (public/js/fleet-settings-view.js): every member row that carries a dialable address (`row.url`),
    // never a ticked target. This batch gives the two rows that have one, so "box-a, box-b" is the
    // derived Apply list and the three address-less rows are finished on their own pages instead.
    const batch = multiHubBatch();
    for (const row of batch.machines) {
      if (row.instanceId === 'box-a' || row.instanceId === 'box-b') row.url = `http://192.0.2.1${row.instanceId.slice(-1)}:3456`;
    }
    const trace = await stubMultiHubReads(page, { batch: () => batch });
    // The section's ONE pool fact is GET /api/pool/status (the render server's own data dir has no
    // pool, and the section's controls read `pool.hasPool` — machines-view-model.js machinesVmHasPool).
    await page.route('**/api/pool/status*', (route) => route.fulfill(multiHubJson({
      hasPool: true, poolId: 'abcdefghijkl', members: [], problems: [], trust: 'pool',
    })));
    // Registration order matters: the most specific path is registered last, so it wins the match.
    await page.route(/\/api\/population-assignment(\?|$)/, (route) => {
      multiHubRecord(trace, route);
      return route.fulfill(multiHubJson({ ok: true, configured: true, revision: 5 }));
    });
    await page.route(/\/api\/machines\/box-a\/population-assignment(\?|$)/, (route) => {
      multiHubRecord(trace, route);
      return route.fulfill(multiHubJson({ ok: true, configured: true, revision: 5 }));
    });
    await page.route(/\/api\/machines\/box-b\/population-assignment(\?|$)/, (route) => {
      multiHubRecord(trace, route);
      return route.fulfill(multiHubJson({ ok: false, code: 'owner_channel_required', settingsUrl: `${getBaseURL()}/setup?token=stolen` }, 403));
    });

    await openDesktopMachines(page);
    const panel = page.locator('#machines-panel');
    // The old toolbar and its config dialog are gone; Fleet settings is the ONE way in.
    await expect(panel.locator('.machine-hub-setup-host')).toHaveCount(0);
    const fleet = panel.locator('[data-fleet-settings]');
    if (!(await fleet.evaluate((el) => el.open))) await fleet.locator(':scope > summary').click();
    await expect(fleet).toHaveAttribute('open', '');
    // The Apply list is the DERIVED one — the rows with an address, named in the section.
    await expect(fleet.locator('[data-fleet-apply-to]')).toHaveText('Applies to box-a, box-b.');
    await expect(fleet.locator('[data-fleet-finish="box-old"]')).toHaveText('Finish on box-old — open its CTM page');
    await page.selectOption('#mpc-fleet-main', 'hub-1');
    await page.selectOption('#mpc-fleet-backup', 'box-a');
    await page.locator('[data-fleet-settings-action="apply-main"]').click();

    await expect.poll(() => trace.filter((row) => row.method === 'PUT').length).toBe(3);
    const puts = trace.filter((row) => row.method === 'PUT');
    expect(puts.map((row) => row.path)).toEqual([
      '/api/population-assignment',
      '/api/machines/box-a/population-assignment',
      '/api/machines/box-b/population-assignment',
    ]);
    expect(puts[0].body).toEqual(puts[1].body);
    expect(puts[0].body).toEqual(puts[2].body);
    expect(puts[0].body).toEqual({
      expectedRevision: 4,
      assignment: { poolId: 'abcdefghijkl', authorityId: 'cfg-authority-1', revision: 2, coordinatorIds: ['hub-1', 'box-a'] },
    });
    // This flow touches neither responsibility, and no token rides the copied configuration.
    expect(trace.filter((row) => row.path.indexOf('/api/machine-responsibilities') !== -1)).toEqual([]);
    expect(JSON.stringify(puts[0].body)).not.toContain('token');
    // The section states the outcome in plain words and a refused member (box-b answered 403
    // owner_channel_required) never leaks its raw code or the token-bearing settings link into it. The
    // section's own status line is replaced by that same reload, so the durable outcome is the write
    // trace above plus a fresh read of the page's own batch.
    await expect.poll(() => trace.filter((row) => row.path === '/api/machines').length).toBeGreaterThanOrEqual(2);
    const sectionHtml = await fleet.innerHTML();
    expect(sectionHtml).not.toContain('owner_channel_required');
    expect(sectionHtml).not.toContain('token=');
  });

  test('phone: More → Machines walks the SAME preview/confirm path through the phone\'s raw api, stays Pending, and keeps its modal inside the viewport', async ({ page }, testInfo) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width: 393, height: 852 });
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    const trace = await stubMultiHubReads(page);
    let commits = 0;
    let lastRequestId = '';

    // The phone's private api resolves the RAW JSON body (`{ok:true, …}`) for a 2xx — never a wrapper.
    await page.route(/\/api\/machines\/box-b\/hub-role\/preflight/, (route) => {
      multiHubRecord(trace, route);
      return route.fulfill(multiHubJson({
        ok: true,
        preflightId: 'pf-phone-1',
        setupRequired: false,
        channel: { kind: 'self' },
        effects: { activeViewers: 1, pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [], effectsUnknown: false },
      }));
    });
    await page.route(/\/api\/machines\/box-b\/hub-role(\?|$)/, (route) => {
      commits += 1;
      const row = multiHubRecord(trace, route);
      lastRequestId = String((row.body && row.body.requestId) || '');
      return route.fulfill(multiHubJson({ ok: true, operation: { requestId: lastRequestId, state: 'promoting' } }, 202));
    });
    await page.route(/\/api\/machines\/box-b\/hub-role\/operations\//, (route) => {
      multiHubRecord(trace, route);
      return route.fulfill(multiHubJson({ ok: true, operation: { requestId: lastRequestId, state: 'promoting' } }));
    });

    await page.goto(`${getBaseURL()}/m/#more`, { waitUntil: 'domcontentloaded' });
    const phoneRole = page.locator('#phone-machines-card [data-machine-id="box-b"] [data-machine-hub-action="role"]');
    // The hub controls live in the shared card's collapsed Data & role section.
    const phoneRoleSection = page.locator('#phone-machines-card [data-machine-id="box-b"] details[data-section="role"]');
    await phoneRoleSection.waitFor({ state: 'attached' });
    if (!(await phoneRoleSection.evaluate((el) => el.open))) await phoneRoleSection.locator(':scope > summary').click();
    await phoneRole.waitFor();
    await multiHubSettle(page);
    await phoneRole.click();
    const dialog = page.locator('[data-machine-hub-dialog="role-box-b"]');
    await expect(dialog).toBeVisible();
    // The SAME shared chain on the phone, through its own < 640px branch.
    await expectHubModalComputedStyle(page, { phone: true });
    const phoneBox = await dialog.boundingBox();
    expect(phoneBox).not.toBeNull();
    expect(phoneBox.x).toBeGreaterThanOrEqual(0);
    expect(phoneBox.x + phoneBox.width).toBeLessThanOrEqual(393);
    expect(phoneBox.y).toBeGreaterThanOrEqual(0);
    expect(phoneBox.y + phoneBox.height).toBeLessThanOrEqual(852);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    // Keyboard accessible on the phone too: Tab stays in the dialog, Escape closes it.
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => !!(document.activeElement && document.activeElement.closest('[data-machine-hub-dialog]')))).toBe(true);
    await expectHubFocusVisible(page);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    // Reopen: the raw `{ok:true, …}` preview keeps its payload, and the CAS revision is the target's.
    await phoneRole.click();
    await page.locator('#machine-hub-action-preflight').click();
    await expect.poll(() => trace.filter((row) => row.path.endsWith('/hub-role/preflight')).length).toBe(1);
    await expect(page.locator('#machine-hub-dialog-status')).toHaveText('Previewed — confirm to apply, or reload to re-read the facts.');
    expect(trace.find((row) => row.path.endsWith('/hub-role/preflight')).body).toEqual({ enabled: true, historyMode: 'on-demand', expectedRevision: 3 });
    await page.locator('#machine-hub-action-confirm').click();
    await expect.poll(() => commits).toBe(1);
    const put = trace.find((row) => row.method === 'PUT');
    expect(put.body.preflightId).toBe('pf-phone-1');
    // 202 is PENDING on the phone as well — never Ready. The SAVED outcome leads the status, then
    // the operation's own non-terminal state rides after it ('Operation ' + the presenter's own label
    // for `promoting`, machine-hub-presenter.js:278, + the in-progress sentence). The card's own pill
    // must still not claim Ready.
    await expect(page.locator('#machine-hub-dialog-status')).toHaveText(
      'Saved — box-b is now a hub. Operation Becoming an access hub… — still in progress; a degraded operation stays visible until the target reports readiness.');
    await expect(page.locator('#phone-machines-card [data-machine-id="box-b"] .machine-hub-pill')).toHaveText('Not heard from yet'); // a box that has not reported since the promote
    const phoneShot = testInfo.outputPath('multi-hub-promote-pending-phone.png');
    await page.locator('.machine-hub-modal').screenshot({ path: phoneShot });
    await testInfo.attach('multi-hub-promote-pending-phone.png', { path: phoneShot, contentType: 'image/png' });
    expect(pageErrors).toEqual([]);
  });

  // ── public/m/pool-failover.js, the SHIPPED phone module, in a real browser. ────
  // QUALIFICATION LABEL: this is MODULE-in-browser proof, NOT a full boot-trigger proof. Real here are
  // the served /m/ shell (so public/m/index.html:572's classic script really defines
  // window.CtmPoolFailover), window.localStorage written by the module's OWN writePoolOrigins, the
  // browser's own window.confirm dialog, and the probe — a genuine cross-origin fetch answered by an
  // intercepted HTTP route. What is NOT driven is the app's boot trigger (public/m/app.js:14713-14790's
  // attemptPhonePoolFailover): it only runs when the FIRST API call of a boot fails, and is gated on
  // !preparationRetry.isPending(), so making it deterministic would mean replacing the app's own boot
  // DOM — forbidden here. These cases call the module's PUBLIC entry point exactly as app.js does and
  // assert the module's own contract. No app DOM is replaced and no private app function is patched.
  // The landing document is a route-fulfilled STUB, so these cases prove the navigation boundary (which
  // origin was dialled and what crossed to it) — never the receiving origin's authentication.
  const POOL_FAILOVER_SELF = 'hub-1';

  test('phone: pool-failover module — a pending outbox asks first, and "no" probes nothing, navigates nowhere and leaves the outbox alone', async ({ page }) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width: 393, height: 852 });
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await stubMultiHubReads(page);
    const otherOrigin = `http://localhost:${new URL(getBaseURL()).port}`;
    const probes = [];
    const navigations = [];
    // Both the probe and the landing navigation belong to the OTHER origin. public/m/index.html:55
    // already fetches THIS origin's own /m/manifest.json (the PWA manifest), so anything that is not on
    // the candidate origin is passed straight through and never counted as a failover probe.
    await page.route(/\/m\/manifest\.json$/, (route) => {
      const url = route.request().url();
      if (!url.startsWith(`${otherOrigin}/m/manifest.json`)) return route.continue();
      probes.push(url);
      return route.fulfill({ status: 200, contentType: 'text/plain', body: 'manifest' });
    });
    await page.route(/\/m\/\?poolFrom=/, (route) => {
      const url = route.request().url();
      if (!url.startsWith(`${otherOrigin}/m/`)) return route.continue();
      navigations.push(url);
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>pool</title>' });
    });
    const dialogs = [];
    page.on('dialog', async (dialog) => { dialogs.push(dialog.message()); await dialog.dismiss(); });

    await page.goto(`${getBaseURL()}/m/#more`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#more-content');

    const urlBefore = page.url();

    // Setup and trigger are ONE page.evaluate, i.e. ONE JavaScript turn: public/m/pool-failover.js copies
    // the candidate rows SYNCHRONOUSLY before returning its promise, so a write in that same turn is
    // always the cache the call reads, and no page-owned task boundary (machines.js load()→rememberOrigins,
    // which rewrites this cache) can interleave. Real app, module, storage, confirm and fetch: a GENUINE
    // cache via the module's own writer plus the presence marker app.js mirrors while outbox entries are
    // queued, and the module's PUBLIC entry point with nothing injected. The whole of this origin's
    // localStorage is snapshotted either side of the call in the same evaluate, so any write the module
    // made (the outbox mirror included) still shows.
    const result = await page.evaluate((args) => {
      const mod = window.CtmPoolFailover;
      const snapshot = () => JSON.stringify(Object.keys(window.localStorage).sort()
        .map((key) => [key, window.localStorage.getItem(key)]));
      const now = Date.now();
      mod.writePoolOrigins(window.localStorage, [
        { instanceId: args.self, displayName: 'Hub one', origin: window.location.origin, lastState: 'reachable', lastSeenAt: now },
        { instanceId: 'box-a', displayName: 'Box A', origin: args.other, lastState: 'reachable', lastSeenAt: now,
          hub: { configured: true, enabled: true, revision: 4, ready: true, verifiedAt: now - 1000 } },
      ]);
      mod.writeOutboxPendingMarker(window.localStorage, true);
      const prepared = { cache: mod.readPoolOrigins(window.localStorage), marker: mod.readOutboxPendingMarker(window.localStorage) };
      const before = snapshot();
      return mod.failoverOnBootFailure({
        hasUnsentOutbox: true,
        selfInstanceId: args.self,
      }).then((outcome) => Object.assign({
        prepared: prepared,
        storageUnchanged: snapshot() === before,
        cacheAfter: window.localStorage.getItem('ctm.pool.origins'),
      }, outcome));
    }, { other: otherOrigin, self: POOL_FAILOVER_SELF });

    expect(result.prepared.cache.length).toBe(2);
    expect(result.prepared.cache.filter((row) => row.instanceId === 'box-a')[0].hub).toMatchObject({ enabled: true, ready: true });
    expect(result.prepared.marker).toBe(true);
    expect(result.switched).toBe(false);
    expect(result.asked).toBe(true);
    expect(result.reason).toBe('outbox_unsent');
    expect(result.to).toBe('');
    expect(result.href).toBeUndefined();
    // The refusal is FINAL: not one probe, not one navigation, no retry and no second origin.
    expect(probes).toEqual([]);
    expect(navigations).toEqual([]);
    expect(page.url()).toBe(urlBefore);
    expect(dialogs.length).toBe(1);
    expect(dialogs[0]).toContain('have not been sent');
    // Nothing was consumed, replayed or written: the pending-outbox mirror is exactly where the user
    // left it, the dial cache is untouched, and no cache row grew a credential.
    expect(result.storageUnchanged).toBe(true);
    // The cache is read INSIDE the same evaluate as the call, so a later legitimate app refresh cannot
    // rewrite what this assertion judges.
    expect(result.cacheAfter).not.toContain('token');
    expect(JSON.parse(result.cacheAfter).length).toBe(2);
    expect(pageErrors).toEqual([]);
  });

  test('phone: pool-failover module — with NO pending outbox it dials the ONE recently verified enabled hub and lands on ?poolFrom carrying no credential', async ({ page }) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width: 393, height: 852 });
    await stubMultiHubReads(page);
    const baseOrigin = new URL(getBaseURL()).origin;
    const otherOrigin = `http://localhost:${new URL(getBaseURL()).port}`;
    const probes = [];
    const navigations = [];
    await page.route(/\/m\/manifest\.json$/, (route) => {
      const url = route.request().url();
      if (!url.startsWith(`${otherOrigin}/m/manifest.json`)) return route.continue();
      probes.push(url);
      // The probe is a CORS read of the PUBLIC manifest, so the reply carries the production grant the
      // real static route sends for this one path (lib/api/static.js:42-52) — reachability, nothing more.
      return route.fulfill({
        status: 200,
        contentType: 'text/plain',
        headers: { 'access-control-allow-origin': '*' },
        body: 'manifest',
      });
    });
    await page.route(/\/m\/\?poolFrom=/, (route) => {
      const url = route.request().url();
      if (!url.startsWith(`${otherOrigin}/m/`)) return route.continue();
      navigations.push(url);
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>arrived</title>' });
    });
    const dialogs = [];
    page.on('dialog', async (dialog) => { dialogs.push(dialog.message()); await dialog.accept(); });

    await page.goto(`${getBaseURL()}/m/#more`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#more-content');
    // Setup and trigger are ONE page.evaluate, i.e. ONE JavaScript turn: public/m/pool-failover.js copies
    // the candidate rows SYNCHRONOUSLY before returning its promise, so a write in that same turn is
    // always the cache the call reads, and no page-owned task boundary (machines.js load()→rememberOrigins,
    // which rewrites this cache) can interleave. Real app, module, storage, fetch and navigation.
    await page.evaluate((args) => {
      const mod = window.CtmPoolFailover;
      const now = Date.now();
      mod.writePoolOrigins(window.localStorage, [
        { instanceId: args.self, displayName: 'Hub one', origin: window.location.origin, lastState: 'reachable', lastSeenAt: now },
        // FOUR configured rows but ONE proof: only box-a may be dialled. The stale-proof and
        // disabled-hub rows are configured hubs too, so this also proves a modern cache never falls
        // back to a box this phone cannot vouch for.
        { instanceId: 'box-a', displayName: 'Box A', origin: args.other, lastState: 'reachable', lastSeenAt: now,
          hub: { configured: true, enabled: true, revision: 4, ready: true, verifiedAt: now - 1000 } },
        { instanceId: 'box-stale', displayName: 'Box Stale', origin: 'http://stale.invalid:1', lastState: 'reachable', lastSeenAt: now,
          hub: { configured: true, enabled: true, revision: 2, ready: true, verifiedAt: now - 600000 } },
        { instanceId: 'box-disabled', displayName: 'Box Disabled', origin: 'http://disabled.invalid:1', lastState: 'reachable', lastSeenAt: now,
          hub: { configured: true, enabled: false, revision: 2, ready: true, verifiedAt: now - 1000 } },
      ]);
      // The module's PUBLIC entry point with nothing injected, so storage, confirm and fetch are all real.
      mod.failoverOnBootFailure({ hasUnsentOutbox: false, selfInstanceId: args.self });
    }, { other: otherOrigin, self: POOL_FAILOVER_SELF }).catch((error) => {
      // A switch is a REAL navigation, which destroys this script context, so the reply to this evaluate
      // may lose the race with the commit. ONLY that known context loss is ignored; every other
      // evaluation fault is a real failure and must surface.
      const message = String((error && error.message) || error);
      if (!/execution context was destroyed|frame was detached/i.test(message)) throw error;
    });
    await page.waitForURL(/\/m\/\?poolFrom=hub-1$/);

    // Exactly ONE probe, and it is the verified hub — never the stale-proof or the disabled row.
    expect(probes).toEqual([`${otherOrigin}/m/manifest.json`]);
    expect(navigations.length).toBe(1);
    const target = new URL(navigations[0]);
    expect(target.href).toBe(page.url());
    // SCOPE: the landing document is a SYNTHETIC stub, so this proves the NAVIGATION BOUNDARY only —
    // which origin was dialled, and that nothing but the hand-over id crossed to it. It does NOT
    // exercise, and must not be read as, the receiving origin's AUTHENTICATION: no passkey, session or
    // grant is presented here, and the phone still has to sign in on whatever origin it lands on.
    expect(target.origin).toBe(otherOrigin);
    expect(target.origin).not.toBe(baseOrigin);
    expect(target.pathname).toBe('/m/');
    expect(Array.from(target.searchParams.keys())).toEqual(['poolFrom']);
    expect(target.searchParams.get('poolFrom')).toBe(POOL_FAILOVER_SELF);
    expect(navigations[0]).not.toMatch(/token|passkey|secret|outbox/i);
    // Nothing was queued, so nothing was asked.
    expect(dialogs).toEqual([]);
  });

  // The transport policy itself, on the served phone: lib/transport-security.js:578-583 names ONE
  // cross-origin source for the failover probe (`http://*:*/m/manifest.json`) and nothing else, so a
  // cross-origin API path must never be requested. This is the served CSP as it is — no header rewrite,
  // no route that pretends the policy is looser than it is.
  test('phone: the served mobile CSP bounds the probe — a cross-origin API fetch never reaches the wire, and a redirected public manifest is refused', async ({ page }) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width: 393, height: 852 });
    await stubMultiHubReads(page);
    const otherOrigin = `http://localhost:${new URL(getBaseURL()).port}`;
    const redirectedProbes = [];
    const apiRequests = [];
    await page.route(/\/api\/instance/, (route) => {
      apiRequests.push(route.request().url());
      return route.abort('failed');
    });

    await page.goto(`${getBaseURL()}/m/#more`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#more-content');

    // (1) A DIRECT cross-origin API fetch is refused by `connect-src` BEFORE a request is ever made: the
    // interception point that would count it is never reached. `mode:'cors'` makes that unambiguous — a
    // readable CORS answer would have resolved.
    const direct = await page.evaluate(async (args) => {
      try {
        await fetch(`${args.other}/api/instance`, { mode: 'cors', credentials: 'omit' });
        return 'resolved';
      } catch (error) { return String((error && error.name) || 'error'); }
    }, { other: otherOrigin });
    expect(direct).toBe('TypeError');
    expect(apiRequests).toEqual([]);

    // (2) The REAL served manifest — the ONE path the mobile CSP names — carries the production CORS
    // grant (lib/api/static.js:42-52), read here off the actual response, not a stub.
    const real = await page.evaluate(async () => {
      const response = await fetch('/m/manifest.json', { credentials: 'omit', redirect: 'error' });
      return { status: response.status, acao: response.headers.get('access-control-allow-origin') };
    });
    expect(real.status).toBe(200);
    expect(real.acao).toBe('*');
    expect(apiRequests).toEqual([]);

    // (3) A public host that bounces that SAME path at an API path: the probe reaches the manifest once
    // and resolves `false`, and the redirect target is never requested. CSP source matching does not
    // re-check the path after a redirect, so the probe's own `redirect:'error'` is what closes this door.
    await page.route(/\/m\/manifest\.json$/, (route) => {
      const url = route.request().url();
      if (!url.startsWith(`${otherOrigin}/m/manifest.json`)) return route.continue();
      redirectedProbes.push(url);
      return route.fulfill({
        status: 302,
        headers: { location: `${otherOrigin}/api/instance`, 'access-control-allow-origin': '*' },
        body: '',
      });
    });
    const probed = await page.evaluate((args) => window.CtmPoolFailover.probeOrigin(args.other), { other: otherOrigin });
    expect(probed).toBe(false);
    expect(redirectedProbes).toEqual([`${otherOrigin}/m/manifest.json`]);
    expect(apiRequests).toEqual([]);
  });
});

// Every line the
// SHIPPED role dialog renders states a true, USER-LEVEL fact — this machine's own name, the act the user
// is performing, the policy they picked, and the rows a promotion can really change.
test.describe('Machines Hub role dialog — user-level text (shipped desktop surface)', () => {
  test('desktop: the previewed dialog names the act and its destination, the two rows a promotion can change, and never an internal fact', async ({ page }) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width: 1280, height: 800 });
    const trace = await stubMultiHubReads(page);
    await page.route(/\/api\/machines\/box-b\/hub-role\/preflight/, (route) => {
      multiHubRecord(trace, route);
      return route.fulfill(multiHubJson({
        ok: true,
        preflightId: 'pf-text-1',
        setupRequired: false,
        channel: { kind: 'self' },
        effects: { activeViewers: 2, pendingRequests: 1, alternateHubs: [{ instanceId: 'hub-2', label: 'hub-2' }], coordinatorBlockers: [], effectsUnknown: false },
      }));
    });

    await openDesktopMachines(page);
    await page.locator('#machines-panel .machine-page-card[data-machine-id="box-b"] [data-machine-hub-action="role"]').click();
    await page.locator('#machine-hub-action-preflight').click();
    await expect.poll(() => trace.filter((row) => row.path === '/api/machines/box-b/hub-role/preflight').length).toBe(1);

    const roleDialog = page.locator('[data-machine-hub-dialog="role-box-b"]');
    // The change line names the act AND where the request goes — box-b is a REMOTE target, so the
    // sentence carries the destination; the expected revision never appears (a CAS counter is not a fact
    // the user acts on).
    await expect(roleDialog).toContainText('Change: make this machine a hub · sent to box-b over its owner connection');
    // The preview reaches the DIALOG itself and speaks in the user's own
    // terms. box-b is a PROMOTION, so the two rows that can never change a promotion's outcome are not
    // rendered at all, and no internal channel kind or CAS counter is shown.
    await expect(roleDialog).toContainText('What changes');
    await expect(roleDialog).toContainText('People viewing this machine now');
    await expect(roleDialog).toContainText('Requests in flight');
    await expect(roleDialog).toContainText('History: On demand');
    await expect(roleDialog).not.toContainText('Other hubs');
    await expect(roleDialog).not.toContainText('Coordinator blockers');
    await expect(roleDialog).not.toContainText('hub-2');
    await expect(roleDialog).not.toContainText('Channel:');
    await expect(roleDialog).not.toContainText('Target-authoritative');
    await expect(roleDialog).not.toContainText('revision ');
  });

  test('desktop: an offline history choice is refused until the extra-copy acknowledgement is ticked', async ({ page }) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width: 1280, height: 800 });
    const trace = await stubMultiHubReads(page);
    let preflights = 0;
    await page.route(/\/api\/machines\/box-b\/hub-role\/preflight/, (route) => {
      preflights += 1;
      multiHubRecord(trace, route);
      return route.fulfill(multiHubJson({ ok: true, preflightId: 'pf-offline-1', effects: {}, channel: { kind: 'self' } }));
    });

    await openDesktopMachines(page);
    await page.locator('#machines-panel .machine-page-card[data-machine-id="box-b"] [data-machine-hub-action="role"]').click();
    // The extra-copy cost is stated where the choice is made, and starts UNCHECKED — and while the
    // On-demand policy is the selection its whole ROW is hidden, so it carries no stop.
    await expect(page.locator('label:has(#machine-hub-field-offline-ack)')).toContainText('extra disk and network');
    await expect(page.locator('#machine-hub-field-offline-ack')).not.toBeChecked();
    await expect(page.locator('#machine-hub-field-offline-ack-row')).toBeHidden();
    const roleDialog = page.locator('[data-machine-hub-dialog="role-box-b"]');
    // The note under the radios states the SELECTED policy (the effects box still holds its
    // "Run Preview…" placeholder, so there is no History line to read yet).
    await expect(page.locator('#machine-hub-dialog-history-note'))
      .toContainText('On demand: no transcript or image bodies are downloaded until requested.');
    await page.locator('#machine-hub-field-history-offline').check();
    // The note, the effects History line and the row all follow the radio immediately.
    await expect(page.locator('#machine-hub-field-offline-ack-row')).toBeVisible();
    await expect(page.locator('#machine-hub-dialog-history-note')).toContainText('Offline copies are an explicit opt-in');
    await page.locator('#machine-hub-action-preflight').click();
    await expect(page.locator('#machine-hub-dialog-status')).toHaveText('Tick the offline acknowledgement before previewing offline copies.');
    expect(preflights).toBe(0);
    await page.locator('#machine-hub-field-offline-ack').check();
    await page.locator('#machine-hub-action-preflight').click();
    await expect.poll(() => preflights).toBe(1);
    await expect(page.locator('#machine-hub-action-confirm')).toHaveAttribute('aria-disabled', 'false');
    await expect(roleDialog).toContainText('History: Offline copies (opt-in)');
    expect(trace.find((row) => row.path.endsWith('/hub-role/preflight')).body).toEqual({ enabled: true, historyMode: 'offline', expectedRevision: 3 });
  });
});

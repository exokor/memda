// @ts-check
// Browser
// validation of the sidebar worker-nesting render. This is the ONE thing that must run
// against a real /ctm-dev instance (real DOM, real CSS cascade for .session-item.worker/
// .nested/.worker-badge/.model-chip); everything else (helper logic, escaping, keyed-
// reconcile node identity) has fast, browser-free coverage in
// tests-integration/sidebar-worker-nesting.test.js.
//
// This spec is written for the reviewer to run — it is NOT run as
// part of implementing this change (no /ctm-dev instance is started here).
const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
// The sidebar fixtures this spec shares with sidebar-worker-done-fold.spec.js (the
// "N done" fold cases) live in the sibling module, the same convention as
// mobile-session-header-fit.helpers.js: revealSessionsSidebar, seedCodexLeadWorkers,
// expandWorkerGroupFolds.
const { revealSessionsSidebar, seedCodexLeadWorkers, expandWorkerGroupFolds } = require('./sidebar-worker-fold-helper');
installRenderIsolation(test);

// The pane is a conversation log — section.prompt-turn cards, the newest one open.
async function expectVisibleNativeChildMessage(page, marker, testInfo) {
  const content = page.locator('#native-subagent-review-pane .native-review-content');
  try {
    await expect(content.locator('section.prompt-turn').last()).toBeVisible();
    await expect(content).toContainText(marker);
  } catch (error) {
    const diagnostic = await page.locator('#native-subagent-review-pane').evaluate((host) => {
      const inspect = (node) => {
        const style = getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        return {
          tag: node.tagName, className: node.className, text: node.textContent?.slice(0, 240) || '',
          display: style.display, visibility: style.visibility, opacity: style.opacity,
          overflow: style.overflow, rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        };
      };
      return {
        pane: { hidden: host.hidden, rect: inspect(host) },
        content: inspect(host.querySelector('.native-review-content')),
        turns: Array.from(host.querySelectorAll('.native-review-content section.prompt-turn'))
          .map((turn) => ({ ...inspect(turn), header: inspect(turn.querySelector('.prompt-turn-header')),
            body: turn.querySelector('.prompt-turn-response') && inspect(turn.querySelector('.prompt-turn-response')) })),
        viewport: { width: innerWidth, height: innerHeight, scrollWidth: document.documentElement.scrollWidth },
      };
    });
    await testInfo.attach('native-child-visible-render-diagnostic', { body: Buffer.from(JSON.stringify(diagnostic, null, 2)), contentType: 'application/json' });
    throw error;
  }
}

// Three forward pages of conversation rows. Page 1 opens a turn with the human
// prompt and the first assistant row; pages 2-3 continue that turn — the shape the auto-load has to
// stitch into one log without a single click. Coverage carries the current counts (no raw items).
// The page-2 row keeps the hostile payload the old raw-record fixture carried, so the sanitizer
// assertions still bite on real turn markup.
const HOSTILE_PAYLOAD = '<img src=x onerror=alert(1)><form action="/api/sessions/workers/retire" method="post" onsubmit="alert(1)"><input autofocus name="ids" value="wp4-worker-a"><button type="submit" formaction="/api/sessions/workers/retire" formmethod="post">Submit child form</button></form><div contenteditable="TRUE" autofocus>Editable child content</div>';

function conversationPage({ key, id, leadId, provider, label, cursor }) {
  const pageNumber = cursor ? Number(String(cursor).replace('cursor-', '')) : 1;
  const nextCursor = pageNumber < 3 ? `cursor-${pageNumber + 1}` : null;
  const messages = pageNumber === 1
    ? [
      { id: `${id}-p1`, role: 'user', text: 'Distinct child transcript page 1', timestamp: '2026-10-13T02:00:00.000Z', metadata: { v: 1 }, provenance: 'human' },
      { id: `${id}-a1`, role: 'assistant', text: 'First child reply on page 1, long enough to render as an ordinary assistant row rather than a collapsed self-thought.', timestamp: '2026-10-13T02:00:01.000Z', metadata: { v: 1 } },
    ]
    : [{
      id: `${id}-a${pageNumber}`, role: 'assistant',
      text: pageNumber === 2
        ? `Distinct child page two ${HOSTILE_PAYLOAD}`
        : 'Distinct child page three',
      timestamp: `2026-10-13T02:00:0${pageNumber}.000Z`, metadata: { v: 1 },
    }];
  return {
    version: 1, readOnly: true,
    child: {
      key, id, leadId, provider, kind: provider === 'codex' ? 'worker' : 'general-purpose', label,
      model: provider === 'codex' ? 'gpt-5-codex' : 'claude-sonnet-5', status: provider === 'codex' ? 'running' : 'done',
    },
    state: 'ready',
    messages,
    nextCursor,
    range: { startByte: (pageNumber - 1) * 53, endByte: pageNumber * 53, snapshotBytes: 159 },
    coverage: { skippedRecords: 0, malformedRecords: 0, partialTail: false, atSnapshotEnd: nextCursor === null },
  };
}

// Coverage fixtures: a single page whose coverage counts drive the footer line.
function coveragePage({ id, leadId, provider = 'claude', label, skippedRecords = 0, malformedRecords = 0, text = 'Coverage fixture reply' }) {
  return {
    version: 1, readOnly: true,
    child: { key: `${provider}:${id}`, id, leadId, provider, label, model: 'claude-sonnet-5', status: 'done' },
    state: 'ready',
    messages: [
      { id: `${id}-p`, role: 'user', text: `${label} prompt`, timestamp: null, metadata: { v: 1 }, provenance: 'human' },
      { id: `${id}-a`, role: 'assistant', text, timestamp: null, metadata: { v: 1 } },
    ],
    nextCursor: null,
    range: { startByte: 0, endByte: 40, snapshotBytes: 40 },
    coverage: { skippedRecords, malformedRecords, partialTail: false, atSnapshotEnd: true },
  };
}

async function assertSafeTranscriptMarkup(page) {
  const stats = await page.locator('#native-subagent-review-pane .native-review-content').evaluate((content) => ({
    controls: content.querySelectorAll('form, input, select, option, optgroup, textarea, fieldset, legend, label, output, datalist, button[type="submit"]').length,
    formAttributes: content.querySelectorAll('[action], [method], [form], [formaction], [formenctype], [formmethod], [formnovalidate], [formtarget]').length,
    editable: content.querySelectorAll('[contenteditable]').length,
    autofocus: content.querySelectorAll('[autofocus]').length,
    // Turn markup is rendered from provider text, so the on*/href passes must still bite there.
    eventHandlers: Array.from(content.querySelectorAll('*'))
      .flatMap((node) => Array.from(node.attributes).map((attr) => attr.name.toLowerCase()))
      .filter((name) => name.startsWith('on')).length,
    hrefs: content.querySelectorAll('a[href]').length,
  }));
  expect(stats).toEqual({ controls: 0, formAttributes: 0, editable: 0, autofocus: 0, eventHandlers: 0, hrefs: 0 });
}

async function assertSharedDesktopVerificationBoundary(page) {
  const src = new URL('/js/native-subagent-review.js', page.url()).href;
  await page.evaluate((scriptUrl) => {
    const iframe = document.createElement('iframe');
    iframe.id = 'native-review-verification-probe';
    iframe.srcdoc = `<!doctype html><section id="native-subagent-review-pane" hidden></section>
      <button data-native-review-lead="probe-lead" data-native-review-key="claude:probe-child"
        data-agent="claude" data-native-label="Probe child"></button><script src="${scriptUrl}"></script>`;
    document.body.append(iframe);
  }, src);
  try {
    await page.waitForFunction(() => {
      const probe = document.getElementById('native-review-verification-probe')?.contentWindow;
      return probe?.CTMNativeSubagentReview;
    });
    const waiting = await page.evaluate(async () => {
      const frame = document.getElementById('native-review-verification-probe');
      const probe = frame.contentWindow;
      const lease = {}, events = [];
      const app = probe._ctmState = { activeTab: 'probe-lead', tabOrder: ['probe-lead'], sessions: new Map([['probe-lead', { meta: { label: 'Probe lead' } }]]) };
      probe.__transportStarted = false;
      probe.__postVerifyObserved = false;
      probe.__verificationEvents = events;
      probe.CTMRootPrivateAccess = {
        capture: () => lease, isCurrent: candidate => candidate === lease,
        verifyCurrent: candidate => {
          const afterTransport = probe.__transportStarted;
          events.push(afterTransport ? 'verify-after' : 'verify-before');
          if (afterTransport) return new Promise(resolve => {
            probe.__postVerifyObserved = true;
            probe.__releasePostVerify = () => resolve(candidate === lease);
          });
          return Promise.resolve(candidate === lease);
        },
        registerDisposer: candidate => candidate === lease,
      };
      probe.setPaneVisible = (host, visible) => { host.classList.toggle('active', visible); return true; };
      probe._patchStreamChromeTabVisual = (tab, unit) => {
        tab.classList.toggle('active', !!unit.active);
        tab.setAttribute('aria-selected', String(!!unit.active));
      };
      probe.activeSessionDisplayLabel = (_session, id) => id;
      probe.fetch = async () => {
        events.push('fetch'); probe.__transportStarted = true;
        return { ok: true, json: async () => ({ version: 1, readOnly: true,
          child: { id: 'probe-child', leadId: 'probe-lead', key: 'claude:probe-child', provider: 'claude', label: 'Probe child' },
          state: 'empty', messages: [], nextCursor: null,
          range: { startByte: 0, endByte: 0, snapshotBytes: 0 },
          coverage: { skippedRecords: 0, malformedRecords: 0, partialTail: false, atSnapshotEnd: true },
        }) };
      };
      probe.CTMNativeSubagentReview.bindDesktop({
        getAccess: () => probe.CTMRootPrivateAccess, getState: () => app,
        activeSessionDisplayLabel: probe.activeSessionDisplayLabel,
        registerTab: id => { if (!app.tabOrder.includes(id)) app.tabOrder.push(id); },
        activateTab: id => { app.activeTab = id; probe.CTMNativeSubagentReview.selectTab(id); },
        closeTab() {}, retireTabs() {},
      });
      frame.contentDocument.querySelector('[data-native-review-lead]').click();
      await new Promise(resolve => {
        const check = () => {
          if (probe.__postVerifyObserved) return resolve();
          requestAnimationFrame(check);
        };
        check();
      });
      return { events: events.slice(), status: frame.contentDocument.querySelector('.native-review-status').textContent };
    });
    expect(waiting.events).toEqual(['verify-before', 'fetch', 'verify-after']);
    expect(waiting.status).toContain('Loading transcript');
    await page.evaluate(() => {
      document.getElementById('native-review-verification-probe').contentWindow.__releasePostVerify();
    });
    await page.waitForFunction(() => {
      const host = document.getElementById('native-review-verification-probe')?.contentDocument?.getElementById('native-subagent-review-pane');
      return host && host.textContent.includes('Transcript is empty');
    });
  } finally {
    await page.evaluate(() => {
      const frame = document.getElementById('native-review-verification-probe');
      frame?.contentWindow?.__releasePostVerify?.();
      frame?.remove();
    });
  }
}

function seedSessions(page, { withNative = false } = {}) {
  return page.evaluate(({ withNative }) => {
    const now = Date.now();
    const area = document.getElementById('terminal-area');
    const parentId = 'wp4-parent';
    const workerAId = 'wp4-worker-a';
    const workerBId = 'wp4-worker-b';
    const orphanWorkerId = 'wp4-worker-orphan';

    function addSession(id, meta, extra = {}) {
      const container = document.createElement('div');
      container.id = 'term-' + id;
      container.className = 'term-container';
      area.appendChild(container);
      state.sessions.set(id, {
        id,
        _id: id,
        meta: { id, createdAt: now, lastActivity: now, lastPtyActivity: now, ...meta },
        container,
        writer: { queue: '', followMode: true, _userScrollLocked: false },
        ...extra,
      });
    }

    addSession(parentId, {
      label: 'Delegated worker campaign', cmd: 'claude', agentType: 'claude',
      ...(withNative ? { native_subagents: { items: [
        { key: 'claude:wp4-child', id: 'wp4-child', provider: 'claude', label: 'Child marker', model: 'claude-sonnet-5', status: 'done' },
        { key: 'codex:wp4-codex-child', id: 'wp4-codex-child', provider: 'codex', label: 'Codex child', model: 'gpt-5-codex', status: 'running' },
      ] } } : {}),
    });
    // Two workers nested under the SAME visible parent.
    addSession(workerAId, {
      label: 'Fix the flaky test', cmd: 'claude', agentType: 'claude',
      agentRole: 'worker', parentAgentSessionId: parentId, model_selected: 'claude-sonnet-5',
    });
    addSession(workerBId, {
      label: 'Update the changelog', cmd: 'codex', agentType: 'codex',
      agentRole: 'worker', parentAgentSessionId: parentId, model_selected: 'gpt-5-codex',
    });
    // A worker whose parent is not part of the rendered/visible list at all.
    addSession(orphanWorkerId, {
      label: 'Orphaned worker', cmd: 'claude', agentType: 'claude',
      agentRole: 'worker', parentAgentSessionId: 'wp4-missing-parent',
    });
    // A durable title for the orphan's missing parent so the tooltip can name it even
    // though the parent has no session/unit of its own in this run.
    state.sessions.set('wp4-missing-parent', {
      id: 'wp4-missing-parent', _id: 'wp4-missing-parent',
      meta: { id: 'wp4-missing-parent', title: 'Vanished parent', label: 'Vanished parent' },
    });
    state.sessions.delete('wp4-missing-parent'); // Parent not visible AND not resolvable

    state.tabOrder = [parentId, workerAId, workerBId, orphanWorkerId];
    state.activeTab = parentId;
    renderSessionList(true);
    renderTabs(true);
    return { parentId, workerAId, workerBId, orphanWorkerId };
  }, { withNative });
}

test.describe('sidebar worker nesting', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('two workers render nested under their parent with badge + chip', async ({ page }) => {
    const { parentId, workerAId, workerBId } = await seedSessions(page);
    await revealSessionsSidebar(page);

    const parentRow = page.locator(`#session-list .session-item[data-session-id="${parentId}"]`);
    const workerARow = page.locator(`#session-list .session-item[data-session-id="${workerAId}"]`);
    const workerBRow = page.locator(`#session-list .session-item[data-session-id="${workerBId}"]`);

    await expect(parentRow).toBeVisible();
    await expect(workerARow).toBeVisible();
    await expect(workerBRow).toBeVisible();
    await expect(workerARow).toHaveClass(/\bworker\b/);
    await expect(workerARow).toHaveClass(/\bnested\b/);
    // The worker-badge is retired -- nesting under the
    // parent's toggle unit already says "worker" -- and both children are non-terminal here
    // (no exit signal seeded), so the toggle defaults to expanded with both rows shown.
    await expect(workerARow.locator('.worker-badge')).toHaveCount(0);
    const toggle = page.locator(`#session-list .worker-toggle[data-parent-id="${parentId}"]`);
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(toggle).toContainText('2 workers');
    await expect(workerARow.locator('.model-chip')).toHaveText('claude-sonnet-5');
    await expect(workerARow.locator('.agent-badge')).toHaveCount(0);
    await expect(workerBRow.locator('.model-chip')).toHaveText('gpt-5-codex');

    // DOM order: both workers sit immediately after their parent's own row.
    // `.session-item[data-session-id]` (not the bare `[data-session-id]` attribute
    // selector) -- a non-worker row's `.session-group` WRAPPER also carries
    // data-session-id (same id as its inner `.session-item`), so the bare selector
    // double-counts every non-worker/parent row. A worker row has no wrapper (it's
    // a single top-level `.session-item.worker`), so `.session-item[data-session-id]`
    // yields exactly one match per session, worker or not.
    const order = await page.evaluate(() =>
      Array.from(document.querySelectorAll('#session-list .session-item[data-session-id]')).map(el => el.getAttribute('data-session-id')));
    const pIdx = order.indexOf('wp4-parent');
    expect(order[pIdx + 1]).toBe('wp4-worker-a');
    expect(order[pIdx + 2]).toBe('wp4-worker-b');

    // Sidebar-only, at a readable scale (the element screenshot below is real pixels of
    // #session-list, not a downscaled full-page capture), plus one full-page shot for
    // context (topbar/terminal area around it).
    await page.locator('#session-list').screenshot({ path: test.info().outputPath('wp4-sidebar-worker-nesting.png') });
    await page.screenshot({ path: test.info().outputPath('wp4-sidebar-worker-nesting-fullpage.png'), fullPage: true });

    // The parent's own row DOM node is reused (not replaced) when only a
    // nested worker's status changes -- hover hold on the parent must survive.
    const parentNodeId = await page.evaluate((id) => {
      const el = document.querySelector(`#session-list [data-session-id="${id}"]`).closest('.session-group');
      el.dataset.__wp4Probe = 'kept';
      return el.dataset.__wp4Probe;
    }, parentId);
    expect(parentNodeId).toBe('kept');

    await page.evaluate((id) => {
      const s = state.sessions.get(id);
      s._serverLiveStatus = 'running';
      s._serverLiveStatusAt = Date.now();
      s._serverLiveStatusEventAt = Date.now();
      renderSessionList(true);
    }, workerAId);

    const stillKept = await page.evaluate((id) => {
      const el = document.querySelector(`#session-list [data-session-id="${id}"]`).closest('.session-group');
      return el.dataset.__wp4Probe;
    }, parentId);
    expect(stillKept).toBe('kept');
  });

  test('native Claude and Codex children get distinct right-pane tabs', async ({ page }) => {
    const requestedCursors = [];
    let inFlight = 0;
    let overlapped = false;
    await page.route((url) => url.pathname.includes('/native-subagents/') && url.pathname.endsWith('/messages'), async (route) => {
      const url = new URL(route.request().url());
      const key = decodeURIComponent(url.pathname.split('/native-subagents/')[1].split('/messages')[0]);
      const cursor = url.searchParams.get('cursor') || '';
      const hasCursor = url.searchParams.has('cursor');
      expect(hasCursor).toBe(Boolean(cursor));
      inFlight += 1;
      if (inFlight > 1) overlapped = true;
      requestedCursors.push({ key, cursor, hasCursor });
      const codex = key.startsWith('codex:');
      const label = codex ? 'Codex child' : 'Child marker';
      const provider = codex ? 'codex' : 'claude';
      try {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(
          conversationPage({ key, id: codex ? 'wp4-codex-child' : 'wp4-child', leadId: 'wp4-parent', provider, label, cursor }),
        ) });
      } finally {
        inFlight -= 1;
      }
    });
    const { parentId, workerAId } = await seedSessions(page, { withNative: true });
    await page.evaluate(() => { state.activeTab = 'wp4-worker-b'; renderSessionList(true); renderTabs(true); });
    await revealSessionsSidebar(page);
    await expandWorkerGroupFolds(page, parentId); // The finished claude child folds by default
    let mutationRequests = 0;
    await page.route('**/api/sessions/workers/retire', async (route) => {
      mutationRequests += 1;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ retired: [], refused: [] }) });
    });
    await page.evaluate(() => {
      window.__nativeReviewFormSubmits = 0;
      document.addEventListener('submit', () => { window.__nativeReviewFormSubmits += 1; }, true);
    });
    const row = page.locator(`#session-list [data-native-review-lead="${parentId}"][data-native-review-key="claude:wp4-child"]`);
    await row.click();
    const nativeTab = page.locator('#tabbar .tab').filter({ hasText: 'Child marker' });
    await expect(nativeTab).toBeVisible();
    await expect(nativeTab).toHaveClass(/active/);
    await expect(row).toHaveClass(/\bactive\b/);
    await expect(row).toHaveAttribute('aria-current', 'true');
    expect(await page.evaluate(() => state.activeTab)).not.toBe(parentId);
    expect(await page.evaluate(() => ['wp4-child', 'wp4-codex-child'].some((id) => state.sessions.has(id)))).toBe(false);
    const pane = page.locator('#native-subagent-review-pane');
    await expect(pane).toBeVisible();
    await expect(page.locator('dialog#native-subagent-review')).toHaveCount(0);
    const paneInsideTerminalArea = await pane.evaluate((node) => {
      const area = document.getElementById('terminal-area');
      const host = node.getBoundingClientRect();
      const bounds = area.getBoundingClientRect();
      return host.left >= bounds.left && host.top >= bounds.top && host.right <= bounds.right && host.bottom <= bounds.bottom;
    });
    expect(paneInsideTerminalArea).toBe(true);
    await expect(page.locator('#session-list')).toBeVisible();
    const workerToggle = page.locator(`#session-list .worker-toggle[data-parent-id="${parentId}"]`);
    await workerToggle.click();
    await expect(workerToggle).toHaveAttribute('aria-expanded', 'false');
    await workerToggle.click();
    await expect(workerToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(pane).toContainText('Distinct child transcript page 1');
    await expect(pane.locator('.native-review-subtitle')).toContainText('Claude · claude-sonnet-5 · done');
    const nativeTabId = await nativeTab.getAttribute('data-session-id');
    await page.evaluate(async () => {
      const sessions = Array.from(state.sessions, ([id, session]) => ({
        id, ...(session.meta || {}), label: session.meta?.label || id,
        type: session.meta?.type || 'session', liveStatus: session.meta?.liveStatus || session._serverLiveStatus || 'unknown',
      }));
      await onSessionsList({ sessions, restoring: false });
    });
    await expect(nativeTab).toBeVisible();
    expect(await page.evaluate((id) => state.tabOrder.includes(id), nativeTabId)).toBe(true);
    await expect(row).toHaveAttribute('aria-current', 'true');
    await pane.screenshot({ path: test.info().outputPath('native-subagent-review-desktop.png') });
    await page.screenshot({ path: test.info().outputPath('session-pane-desktop-Claude.png') });
    // The pane is a conversation log. No raw "Transcript record" rows survive anywhere, and
    // the paging chrome is gone with them.
    const content = pane.locator('.native-review-content');
    await expect(content.locator('section.prompt-turn')).toHaveCount(1);
    await expect(pane.locator('details.native-review-raw, .native-review-source')).toHaveCount(0);
    await expect(pane.locator('[data-review-previous], [data-review-next], .native-review-ordinal')).toHaveCount(0);
    // All three pages arrived without a click, strictly one request at a time. The content
    // assertions auto-wait for the chain to finish; the request list is only complete after that.
    await expect(content).toContainText('First child reply on page 1');
    await expect(content).toContainText('Distinct child page two');
    await expect(content).toContainText('Distinct child page three');
    expect(requestedCursors.map(({ key, cursor, hasCursor }) => [key, cursor, hasCursor])).toEqual([
      ['claude:wp4-child', '', false], ['claude:wp4-child', 'cursor-2', true], ['claude:wp4-child', 'cursor-3', true],
    ]);
    expect(overlapped).toBe(false);
    await expect(content.locator('section.prompt-turn').last()).toHaveClass(/expanded/);
    expect(await content.evaluate((node) => node.scrollTop + node.clientHeight >= node.scrollHeight - 2)).toBe(true);
    // Refresh plus exactly one status line.
    await expect(pane.locator('.native-review-footnote')).toHaveText('Read only · tool activity hidden');
    await expect(pane.locator('.native-review-footer button')).toHaveCount(1);
    // The hostile payload travels through turn markup now (not a raw JSON dump), so the
    // assertions are the ones that still mean something there: no live form, no submit control, no
    // surviving event handler — while the row's own text still renders.
    const hostile = await pane.evaluate((host) => {
      const content = host.querySelector('.native-review-content');
      return {
        forms: content.querySelectorAll('form').length,
        submitButtons: content.querySelectorAll('button[type="submit"]').length,
        handlerImages: content.querySelectorAll('img[onerror]').length,
        payloadText: content.textContent.includes('Editable child content'),
      };
    });
    expect(hostile).toEqual({ forms: 0, submitButtons: 0, handlerImages: 0, payloadText: true });
    await row.click();
    await expect(nativeTab).toHaveCount(1);
    await assertSafeTranscriptMarkup(page);
    expect(await page.evaluate(() => window.__nativeReviewFormSubmits)).toBe(0);
    expect(mutationRequests).toBe(0);
    const submitPrevented = await page.evaluate(() => {
      const host = document.getElementById('native-subagent-review-pane');
      const form = document.createElement('form'); form.method = 'post'; form.action = '/api/sessions/workers/retire';
      const submit = document.createElement('button'); submit.type = 'submit'; form.append(submit); host.append(form);
      let event;
      host.addEventListener('submit', (value) => { event = value; }, { capture: true, once: true });
      form.requestSubmit(submit); form.remove();
      return event?.defaultPrevented === true;
    });
    expect(submitPrevented).toBe(true);
    expect(mutationRequests).toBe(0);
    expect(await page.evaluate(() => state.activeTab)).toBe(await nativeTab.getAttribute('data-session-id'));
    // The turn header IS the disclosure — by click and by Enter, with aria-expanded in sync.
    const turn = content.locator('section.prompt-turn').last();
    await expect(turn.locator('.prompt-turn-header')).toHaveAttribute('aria-expanded', 'true');
    await expect(turn.locator('.prompt-turn-response')).toBeVisible();
    await turn.locator('.prompt-turn-header').click();
    await expect(turn).not.toHaveClass(/expanded/);
    await expect(turn.locator('.prompt-turn-header')).toHaveAttribute('aria-expanded', 'false');
    await expect(turn.locator('.prompt-turn-response')).toBeHidden();
    await turn.locator('.prompt-turn-header').press('Enter');
    await expect(turn).toHaveClass(/expanded/);
    await expect(turn.locator('.prompt-turn-header')).toHaveAttribute('aria-expanded', 'true');
    await expect(turn.locator('.prompt-turn-response')).toBeVisible();
    // Refresh reads the snapshot again from cursor '' — three more sequential pages.
    await pane.locator('[data-review-refresh]').click();
    await expect(content).toContainText('Distinct child page three');
    expect(requestedCursors.map(({ key, cursor }) => [key, cursor])).toEqual([
      ['claude:wp4-child', ''], ['claude:wp4-child', 'cursor-2'], ['claude:wp4-child', 'cursor-3'],
      ['claude:wp4-child', ''], ['claude:wp4-child', 'cursor-2'], ['claude:wp4-child', 'cursor-3'],
    ]);
    const codexRow = page.locator(`#session-list [data-native-review-lead="${parentId}"][data-native-review-key="codex:wp4-codex-child"]`);
    await page.evaluate((leadId) => {
      window.setSessionNavigationView('terminal');
      history.replaceState(null, '', location.pathname + location.search
        + `#session=${leadId}&native=${encodeURIComponent('codex:wp4-codex-child')}&view=conv`);
      handleHashRoute();
    }, parentId);
    await expect(page.locator('#native-subagent-review-pane')).toContainText('Codex child');
    await expect.poll(() => page.evaluate(() => window.getSessionNavigationView())).toBe('conversation');
    await expect.poll(() => page.evaluate(() => _parseHashRoute().params)).toMatchObject({
      session: parentId, native: 'codex:wp4-codex-child', view: 'conv',
    });
    await codexRow.focus();
    await page.keyboard.press('Space');
    await expect(page.locator('#native-subagent-review-pane')).toContainText('Codex child');
    await expect(page.locator('#native-subagent-review-pane .native-review-subtitle')).toContainText('Codex · gpt-5-codex · running');
    const codexTab = page.locator('#tabbar .tab').filter({ hasText: 'Codex child' });
    await expect(page.locator('#tabbar .native-review-tab')).toHaveCount(2);
    await expect(codexTab).toHaveClass(/active/);
    await expectVisibleNativeChildMessage(page, 'Distinct child transcript page 1', test.info());
    await page.locator('#native-subagent-review-pane').screenshot({ path: test.info().outputPath('native-subagent-review-desktop-codex.png') });
    await page.screenshot({ path: test.info().outputPath('session-pane-desktop-Codex.png') });
    await nativeTab.click();
    await expect(nativeTab).toHaveClass(/active/);
    await expect(pane).toContainText('Child marker');
    await expect(pane).toContainText('Distinct child transcript page 1');
    await codexTab.click();
    await expect(codexTab).toHaveClass(/active/);
    await expect(pane).toContainText('Codex child');
    const codexTabId = await codexTab.getAttribute('data-session-id');
    const nativeTabMessages = await page.evaluate((id) => {
      const ws = state.ws;
      const original = ws.send;
      const sent = [];
      ws.send = function (payload) {
        try { sent.push(JSON.parse(String(payload))); } catch {}
        return original.call(this, payload);
      };
      try { killSession(id); } finally { ws.send = original; }
      return sent;
    }, codexTabId);
    expect(nativeTabMessages.filter((message) => message.id === codexTabId
      && ['kill', 'create', 'attach', 'resize', 'input', 'terminal-input'].includes(message.type))).toEqual([]);
    await expect.poll(() => page.evaluate(() => state.activeTab)).toBe(parentId);
    await expect(pane).toBeHidden();
    await nativeTab.locator('.close-tab').click();
    await page.locator(`#session-list .session-item[data-session-id="${workerAId}"]`).click();
    await expect.poll(() => page.evaluate(() => state.activeTab)).toBe(workerAId);
    await expect(row).not.toHaveClass(/\bactive\b/);
    await row.click();
    await expect(page.locator('#native-subagent-review-pane')).toContainText('Distinct child transcript page 1');
    await expect(row).toHaveAttribute('aria-current', 'true');
    await assertSharedDesktopVerificationBoundary(page);
    await page.evaluate(() => {
      const lease = window.CTMRootPrivateAccess.capture();
      window._retireRootPrivateStateResources(lease);
    });
    await expect(pane).toBeHidden();
    await expect(pane).not.toContainText('Distinct child transcript page 1');
    await expect(page.locator('#tabbar .native-review-tab')).toHaveCount(0);
    expect(await page.evaluate(() => state.tabOrder.filter((id) => id.startsWith('native-review:')))).toEqual([]);
  });

  // A chained page that fails keeps the turns already shown, shows the error with
  // Retry, and Retry re-requests the FAILED cursor — never page 1.
  test('(native): a failing chained page keeps the loaded turns and Retry resumes at its cursor', async ({ page }) => {
    const { parentId } = await seedSessions(page, { withNative: true });
    await revealSessionsSidebar(page);
    await expandWorkerGroupFolds(page, parentId); // The finished claude child folds by default
    const requests = [];
    let failPageTwo = true;
    await page.route((url) => url.pathname.includes('/native-subagents/') && url.pathname.endsWith('/messages'), async (route) => {
      const url = new URL(route.request().url());
      const cursor = url.searchParams.get('cursor') || '';
      requests.push(cursor);
      if (cursor === 'cursor-2' && failPageTwo) {
        failPageTwo = false;
        await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({
          error: 'review_unavailable', code: 'review_unavailable', message: 'raw server text that must never render',
        }) });
        return;
      }
      const key = decodeURIComponent(url.pathname.split('/native-subagents/')[1].split('/messages')[0]);
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(
        conversationPage({ key, id: 'wp4-child', leadId: parentId, provider: 'claude', label: 'Child marker', cursor }),
      ) });
    });
    await page.locator(`#session-list [data-native-review-lead="${parentId}"][data-native-review-key="claude:wp4-child"]`).click();
    const pane = page.locator('#native-subagent-review-pane');
    await expect(pane).toContainText('Distinct child transcript page 1');
    await expect(pane.locator('.native-review-error')).toHaveText('This child transcript is currently unavailable. Retry when ready.');
    await expect(pane).not.toContainText('raw server text');
    await expect(pane.locator('.native-review-content section.prompt-turn')).toHaveCount(1);
    expect(requests).toEqual(['', 'cursor-2']);
    await pane.locator('[data-review-retry]').click();
    await expect(pane).toContainText('Distinct child page two');
    await expect(pane).toContainText('Distinct child page three');
    await expect(pane.locator('.native-review-error')).toHaveCount(0);
    expect(requests).toEqual(['', 'cursor-2', 'cursor-2', 'cursor-3']);
    await pane.locator('[data-review-close]').click();
    await expect(pane).toBeHidden();
  });

  // A toggle the user makes while pages are still arriving survives every later
  // re-render; Refresh starts a fresh snapshot and re-opens the newest turn.
  test('(native): a user toggle during loading survives later pages, and Refresh resets it', async ({ page }) => {
    const { parentId } = await seedSessions(page, { withNative: true });
    await revealSessionsSidebar(page);
    await expandWorkerGroupFolds(page, parentId); // The finished claude child folds by default
    const requests = [];
    let releasePageTwo;
    const pageTwoGate = new Promise((resolve) => { releasePageTwo = resolve; });
    await page.route((url) => url.pathname.includes('/native-subagents/') && url.pathname.endsWith('/messages'), async (route) => {
      const url = new URL(route.request().url());
      const cursor = url.searchParams.get('cursor') || '';
      requests.push(cursor);
      if (cursor === 'cursor-2') await pageTwoGate;
      const key = decodeURIComponent(url.pathname.split('/native-subagents/')[1].split('/messages')[0]);
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(
        conversationPage({ key, id: 'wp4-child', leadId: parentId, provider: 'claude', label: 'Child marker', cursor }),
      ) });
    });
    await page.locator(`#session-list [data-native-review-lead="${parentId}"][data-native-review-key="claude:wp4-child"]`).click();
    const pane = page.locator('#native-subagent-review-pane');
    const content = pane.locator('.native-review-content');
    const turn = content.locator('section.prompt-turn').last();
    await expect(turn).toHaveClass(/expanded/);
    await expect.poll(() => requests.includes('cursor-2')).toBe(true);
    await turn.locator('.prompt-turn-header').click();
    await expect(turn).not.toHaveClass(/expanded/);
    releasePageTwo();
    await expect(content).toContainText('Distinct child page three');
    await expect(turn).not.toHaveClass(/expanded/);
    await expect(turn.locator('.prompt-turn-header')).toHaveAttribute('aria-expanded', 'false');
    await pane.locator('[data-review-refresh]').click();
    await expect(content).toContainText('Distinct child page three');
    await expect(turn).toHaveClass(/expanded/);
    await expect(turn.locator('.prompt-turn-header')).toHaveAttribute('aria-expanded', 'true');
    await pane.locator('[data-review-close]').click();
    await expect(pane).toBeHidden();
  });

  // The footer line reports the skip counts of every loaded page, and omits the
  // count clause when there is nothing to report.
  test('(native): the footer reports skipped transcript records and drops the clause at zero', async ({ page }) => {
    const { parentId } = await seedSessions(page, { withNative: true });
    await revealSessionsSidebar(page);
    const openWith = (payload) => page.evaluate(({ leadId, payload }) => {
      const row = document.querySelector(`[data-native-review-lead="${leadId}"][data-native-review-key="claude:wp4-child"]`);
      window.CTMNativeSubagentReview.open({ leadId, key: 'claude:wp4-child', trigger: row,
        child: { id: 'wp4-child', leadId, key: 'claude:wp4-child', provider: 'claude', label: 'Child marker', model: 'claude-sonnet-5', status: 'done' },
        requestPage: () => Promise.resolve(payload),
      });
    }, { leadId: parentId, payload });
    await openWith(coveragePage({ id: 'wp4-child', leadId: parentId, label: 'Child marker', skippedRecords: 7, malformedRecords: 5 }));
    const pane = page.locator('#native-subagent-review-pane');
    await expect(pane.locator('.native-review-footnote')).toHaveText('Read only · tool activity hidden · 12 transcript records not shown');
    await openWith(coveragePage({ id: 'wp4-child', leadId: parentId, label: 'Child marker' }));
    await expect(pane.locator('.native-review-footnote')).toHaveText('Read only · tool activity hidden');
    await expect(pane.locator('[data-review-previous], [data-review-next], .native-review-ordinal')).toHaveCount(0);
    await expect(pane.locator('.native-review-footer button')).toHaveCount(1);
  });

  // The forward read is capped at MAX_AUTO_PAGES (a reader that always has a nextCursor
  // must not loop forever), and the footer says so.
  test('(native): the reader stops at the 200-page cap and the footer names it', async ({ page }) => {
    const { parentId } = await seedSessions(page, { withNative: true });
    await revealSessionsSidebar(page);
    await page.evaluate(({ leadId }) => {
      let pages = 0;
      window.__nativePageRequests = [];
      const row = document.querySelector(`[data-native-review-lead="${leadId}"][data-native-review-key="claude:wp4-child"]`);
      window.CTMNativeSubagentReview.open({ leadId, key: 'claude:wp4-child', trigger: row,
        child: { id: 'wp4-child', leadId, key: 'claude:wp4-child', provider: 'claude', label: 'Child marker', model: 'claude-sonnet-5', status: 'done' },
        requestPage: ({ cursor }) => {
          pages += 1;
          window.__nativePageRequests.push(cursor);
          return Promise.resolve({ version: 1, readOnly: true,
            child: { id: 'wp4-child', leadId, key: 'claude:wp4-child', provider: 'claude', label: 'Child marker', model: 'claude-sonnet-5', status: 'done' },
            state: 'ready',
            messages: pages === 1
              ? [{ id: 'cap-p', role: 'user', text: 'Cap fixture prompt', timestamp: null, metadata: { v: 1 }, provenance: 'human' }]
              : [{ id: `cap-${pages}`, role: 'assistant', text: `Cap fixture reply ${pages}`, timestamp: null, metadata: { v: 1 } }],
            nextCursor: `cap-${pages + 1}`,
            range: { startByte: 0, endByte: 10, snapshotBytes: 10 },
            coverage: { skippedRecords: 0, malformedRecords: 0, partialTail: false, atSnapshotEnd: false },
          });
        },
      });
    }, { leadId: parentId });
    const pane = page.locator('#native-subagent-review-pane');
    await expect(pane.locator('.native-review-footnote')).toHaveText('Read only · tool activity hidden · Showing the first 200 pages');
    expect(await page.evaluate(() => window.__nativePageRequests.length)).toBe(200);
    // Page 1 starts at the empty cursor; each later page is requested with the previous page's cursor.
    expect(await page.evaluate(() => window.__nativePageRequests[0])).toBe('');
    expect(await page.evaluate(() => window.__nativePageRequests[199])).toBe('cap-200');
    await expect(pane.locator('.native-review-content')).toContainText('Cap fixture reply 200');
    await pane.locator('[data-review-close]').click();
    await expect(pane).toBeHidden();
  });

  test('native viewer times out an abort-ignoring page reader and allows manual Retry', async ({ page }) => {
    const { parentId } = await seedSessions(page, { withNative: true });
    await revealSessionsSidebar(page);
    await page.evaluate((leadId) => {
      let attempts = 0;
      let releaseFirst;
      window.__releaseExpiredNativePage = () => releaseFirst?.({ version: 1, readOnly: true,
        child: { id: 'wp4-child', leadId, key: 'claude:wp4-child', provider: 'claude', label: 'Child marker', model: 'claude-sonnet-5', status: 'done' }, state: 'ready',
        messages: [{ id: 'late', role: 'assistant', text: 'Late timeout result must stay hidden', timestamp: null, metadata: {} }], nextCursor: null,
        range: { startByte: 0, endByte: 30, snapshotBytes: 30 }, coverage: { skippedRecords: 0, malformedRecords: 0, partialTail: false, atSnapshotEnd: true } });
      const row = document.querySelector(`[data-native-review-lead="${leadId}"][data-native-review-key="claude:wp4-child"]`);
      window.CTMNativeSubagentReview.open({
        leadId, key: 'claude:wp4-child', trigger: row,
        child: { id: 'wp4-child', leadId, key: 'claude:wp4-child', provider: 'claude', label: 'Child marker' },
        requestPage: () => {
          attempts += 1;
          if (attempts === 1) return new Promise((resolve) => { releaseFirst = resolve; });
          return Promise.resolve({ version: 1, readOnly: true,
            child: { id: 'wp4-child', leadId, key: 'claude:wp4-child', provider: 'claude', label: 'Child marker', model: 'claude-sonnet-5', status: 'done' },
            state: 'ready', messages: [{ id: 'retry-msg', role: 'assistant', text: 'Manual retry succeeded', timestamp: null, metadata: {} }], nextCursor: null,
            range: { startByte: 0, endByte: 22, snapshotBytes: 22 }, coverage: { skippedRecords: 0, malformedRecords: 0, partialTail: false, atSnapshotEnd: true } });
        },
      });
    }, parentId);
    // The reader's own request budget fires and paints the error copy; this assertion waits on that
    // paint rather than holding a 7 s deadline of its own, so it runs under the config's
    // `expect.timeout` (playwright.config.js:28 = 60000).
    await expect(page.locator('#native-subagent-review-pane .native-review-error')).toHaveText('Could not load this transcript. Retry when ready.');
    await page.locator('#native-subagent-review-pane [data-review-retry]').click();
    await expect(page.locator('#native-subagent-review-pane')).toContainText('Manual retry succeeded');
    await page.evaluate(() => window.__releaseExpiredNativePage());
    await expect(page.locator('#native-subagent-review-pane')).not.toContainText('Late timeout result must stay hidden');
  });

  test('native viewer maps the API 503 envelope to fixed unavailable copy and waits for manual Retry', async ({ page }) => {
    let requests = 0;
    await page.route((url) => url.pathname.includes('/native-subagents/') && url.pathname.endsWith('/messages'), async (route) => {
      requests += 1;
      expect(new URL(route.request().url()).searchParams.has('cursor')).toBe(false);
      if (requests === 1) {
        await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({
          error: 'review_unavailable', code: 'review_unavailable', message: 'Source unavailable',
        }) });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        version: 1, readOnly: true,
        child: { id: 'wp4-child', key: 'claude:wp4-child', leadId: 'wp4-parent', provider: 'claude', label: 'Child marker', model: 'claude-sonnet-5', status: 'done' },
        state: 'ready', messages: [{ id: 'recovered', role: 'assistant', text: 'Desktop manual retry recovered', timestamp: null, metadata: {} }], nextCursor: null,
        range: { startByte: 0, endByte: 31, snapshotBytes: 31 }, coverage: { skippedRecords: 0, malformedRecords: 0, partialTail: false, atSnapshotEnd: true },
      }) });
    });
    const { parentId } = await seedSessions(page, { withNative: true });
    await revealSessionsSidebar(page);
    await expandWorkerGroupFolds(page, parentId); // The finished claude child folds by default
    await page.clock.install();
    await page.evaluate(({ leadId, targetId }) => {
      const target = state.sessions.get(targetId);
      window.__nativeRestoreWorkerTarget = target;
      state.sessions.delete(targetId);
      state.activeTab = targetId;
      state._savedActiveSession = targetId;
      state.pendingHashSession = null;
      state.pendingHashType = null;
      if (state._pendingHashActivationTimer) clearTimeout(state._pendingHashActivationTimer);
      state._pendingHashActivationTimer = null;
      history.replaceState(null, '', location.pathname + location.search + '#session=' + targetId);
      onServerReady();
    }, { leadId: parentId, targetId: 'wp4-worker-a' });
    await expect.poll(() => page.evaluate(() => state.pendingHashSession)).toBe('wp4-worker-a');
    await expect.poll(() => page.evaluate(() => !!state._pendingHashActivationTimer)).toBe(true);
    await page.clock.runFor(250);
    await expect.poll(() => page.evaluate(() => state.pendingHashSession)).toBe('wp4-worker-a');
    await expect.poll(() => page.evaluate(() => state.pendingHashType)).toBe('active');
    await expect.poll(() => page.evaluate(() => !!state._pendingHashActivationTimer)).toBe(true);
    await page.evaluate((leadId) => {
      state.sessions.set('wp4-worker-a', window.__nativeRestoreWorkerTarget);
      delete window.__nativeRestoreWorkerTarget;
      state.activeTab = leadId;
      renderTabs(true);
    }, parentId);
    await page.locator(`#session-list [data-native-review-lead="${parentId}"][data-native-review-key="claude:wp4-child"]`).click();
    await expect(page.locator('#native-subagent-review-pane .native-review-error')).toHaveText('This child transcript is currently unavailable. Retry when ready.');
    expect(await page.evaluate((leadId) => ({
      pendingHashSession: state.pendingHashSession,
      pendingHashType: state.pendingHashType,
      pendingTimer: state._pendingHashActivationTimer,
      activeTab: state.activeTab,
      hash: location.hash,
    }), parentId)).toEqual({
      pendingHashSession: null,
      pendingHashType: null,
      pendingTimer: null,
      activeTab: `native-review:${encodeURIComponent(parentId)}:claude%3Awp4-child`,
      hash: `#session=${parentId}&native=claude%3Awp4-child`,
    });
    expect(requests).toBe(1);
    await expect(page.locator('#native-subagent-review-pane')).not.toContainText('Source unavailable');
    await page.locator('#native-subagent-review-pane [data-review-retry]').click();
    await expect(page.locator('#native-subagent-review-pane')).toContainText('Desktop manual retry recovered');
    expect(requests).toBe(2);
    await page.evaluate(() => onServerReady());
    await expect(page.locator('#native-subagent-review-pane')).toContainText('Desktop manual retry recovered');
    expect(requests).toBe(2);
    const retryRetirement = await page.evaluate((leadId) => {
      const app = window._ctmState;
      app.pendingHashSession = 'wp4-worker-a';
      app.pendingHashType = 'active';
      history.replaceState(null, '', location.pathname + location.search + '#session=wp4-worker-a');
      window._armSessionHashActivationRetry('wp4-worker-a', 'active');
      const activeOwner = app._sessionHashRetryOwner;
      app.sessions.get(leadId).meta.native_subagents.items = [];
      history.replaceState(null, '', location.pathname + location.search
        + `#session=${leadId}&native=${encodeURIComponent('claude:wp4-child')}`);
      window._handleNativeSessionRoute(_parseHashRoute(), true);
      const nativeOwner = app._sessionHashRetryOwner;
      const beforeRetirement = {
        sameOwner: activeOwner === nativeOwner,
        disposerRegistered: nativeOwner?.disposerRegistered === true,
        timer: nativeOwner?.timer,
        target: nativeOwner?.target,
        nativeKey: nativeOwner?.nativeKey,
        pendingHashSession: app.pendingHashSession,
        pendingHashType: app.pendingHashType,
        activeTab: app.activeTab,
      };
      const oldOwner = nativeOwner;
      _rootPrivateRuntime.retire();
      return {
        ...beforeRetirement,
        timerAfter: app._pendingHashActivationTimer,
        ownerAfter: app._sessionHashRetryOwner,
        oldOwnerTimerAfter: oldOwner?.timer,
        oldOwnerTargetAfter: oldOwner?.target,
        oldOwnerKeyAfter: oldOwner?.nativeKey,
        oldOwnerActiveAfter: oldOwner?.active,
        pendingHashSessionAfter: app.pendingHashSession,
        pendingHashTypeAfter: app.pendingHashType,
        activeTabAfter: app.activeTab,
        nativeTabIdsAfter: window.CTMNativeSubagentReview.tabIds(),
      };
    }, parentId);
    expect(retryRetirement.sameOwner).toBe(true);
    expect(retryRetirement.disposerRegistered).toBe(true);
    expect(retryRetirement.timer).toBeTruthy();
    expect(retryRetirement.target).toBe(parentId);
    expect(retryRetirement.nativeKey).toBe('claude:wp4-child');
    expect(retryRetirement.pendingHashSession).toBe(parentId);
    expect(retryRetirement.pendingHashType).toBe('native');
    expect(retryRetirement.timerAfter).toBeNull();
    expect(retryRetirement.ownerAfter).toBeNull();
    expect(retryRetirement.oldOwnerTimerAfter).toBeNull();
    expect(retryRetirement.oldOwnerTargetAfter).toBe('');
    expect(retryRetirement.oldOwnerKeyAfter).toBe('');
    expect(retryRetirement.oldOwnerActiveAfter).toBe(false);
    expect(retryRetirement.pendingHashSessionAfter).toBeNull();
    expect(retryRetirement.pendingHashTypeAfter).toBeNull();
    expect(retryRetirement.activeTabAfter).not.toBe('wp4-worker-a');
    expect(retryRetirement.nativeTabIdsAfter).toEqual([]);
    expect(requests).toBe(2);
  });

  test('native viewer keeps the replacement open when close and reopen happen in the same task', async ({ page }) => {
    const { parentId } = await seedSessions(page, { withNative: true });
    await revealSessionsSidebar(page);
    await page.evaluate((leadId) => {
      const rows = document.querySelectorAll(`[data-native-review-lead="${leadId}"]`);
      const pageFor = (id, label, provider) => ({ version: 1, readOnly: true,
        child: { id, leadId, key: `${provider}:${id}`, provider, label, model: provider === 'codex' ? 'gpt-5-codex' : 'claude-sonnet-5', status: provider === 'codex' ? 'running' : 'done' }, state: 'ready',
        messages: [{ id, role: 'assistant', text: `${label} latest transcript`, timestamp: null, metadata: {} }], nextCursor: null,
        range: { startByte: 0, endByte: 20, snapshotBytes: 20 }, coverage: { skippedRecords: 0, malformedRecords: 0, partialTail: false, atSnapshotEnd: true } });
      window.CTMNativeSubagentReview.open({ leadId, key: 'claude:wp4-child', trigger: rows[0],
        child: { provider: 'claude', label: 'Old child' }, requestPage: () => Promise.resolve(pageFor('wp4-child', 'Old child', 'claude')) });
      window.CTMNativeSubagentReview.open({ leadId, key: 'codex:wp4-codex-child', trigger: rows[1],
        child: { provider: 'codex', label: 'Replacement child' }, requestPage: () => Promise.resolve(pageFor('wp4-codex-child', 'Replacement child', 'codex')) });
    }, parentId);
    await expect(page.locator('#native-subagent-review-pane')).toContainText('Replacement child latest transcript');
    await expect(page.locator('#native-subagent-review-pane')).toBeVisible();
  });

  test('native viewer abort settles a pending lease check, clears private DOM, and ignores stale completion', async ({ page }) => {
    const { parentId } = await seedSessions(page, { withNative: true });
    await revealSessionsSidebar(page);
    await page.clock.install();
    await page.evaluate((leadId) => {
      let finishVerify;
      window.__finishNativeLeaseVerify = (value) => finishVerify?.(value);
      window.__nativeReviewRequestCount = 0;
      window.__retireNativeReviewLease = null;
      const row = document.querySelector(`[data-native-review-lead="${leadId}"][data-native-review-key="claude:wp4-child"]`);
      window.CTMNativeSubagentReview.open({
        leadId, key: 'claude:wp4-child', trigger: row,
        child: { id: 'wp4-child', leadId, key: 'claude:wp4-child', provider: 'claude', label: 'Private child marker' },
        lease: {}, registerDisposer: (_lease, dispose) => { window.__retireNativeReviewLease = dispose; return true; },
        verifyLease: () => new Promise((resolve) => { finishVerify = resolve; }),
        requestPage: () => { window.__nativeReviewRequestCount += 1; return Promise.resolve({ version: 1, readOnly: true, child: {}, state: 'ready', messages: [], nextCursor: null }); },
      });
    }, parentId);
    await expect.poll(() => page.evaluate(() => typeof window.__finishNativeLeaseVerify)).toBe('function');
    await page.evaluate(() => window.CTMNativeSubagentReview.close());
    await page.evaluate((leadId) => {
      const row = document.querySelector(`[data-native-review-lead="${leadId}"][data-native-review-key="codex:wp4-codex-child"]`);
      window.CTMNativeSubagentReview.open({
        leadId, key: 'codex:wp4-codex-child', trigger: row,
        child: { id: 'wp4-codex-child', leadId, key: 'codex:wp4-codex-child', provider: 'codex', label: 'Fresh replacement child marker' },
        lease: {}, registerDisposer: (_lease, dispose) => { window.__retireCurrentNativeReviewLease = dispose; return true; },
        requestPage: () => Promise.resolve({ version: 1, readOnly: true,
          child: { id: 'wp4-codex-child', leadId, key: 'codex:wp4-codex-child', provider: 'codex', label: 'Fresh replacement child marker', model: 'gpt-5-codex', status: 'running' },
          state: 'ready', messages: [{ id: 'fresh-msg', role: 'assistant', text: 'Fresh replacement transcript', timestamp: null, metadata: {} }], nextCursor: null,
          range: { startByte: 0, endByte: 28, snapshotBytes: 28 }, coverage: { skippedRecords: 0, malformedRecords: 0, partialTail: false, atSnapshotEnd: true } }),
      });
    }, parentId);
    await expect(page.locator('#native-subagent-review-pane')).toContainText('Fresh replacement transcript');
    await page.clock.runFor(5001);
    await page.evaluate(() => window.__finishNativeLeaseVerify(true));
    await expect.poll(() => page.evaluate(() => window.__nativeReviewRequestCount)).toBe(0);
    await expect(page.locator('#native-subagent-review-pane')).toContainText('Fresh replacement transcript');
    await page.evaluate(() => window.__retireNativeReviewLease());
    await expect(page.locator('#native-subagent-review-pane')).toContainText('Fresh replacement transcript');
    await page.evaluate(() => window.__retireCurrentNativeReviewLease());
    await expect(page.locator('#native-subagent-review-pane')).toBeHidden();
    await expect(page.locator('#native-subagent-review-pane')).not.toContainText('Fresh replacement transcript');
    await page.evaluate((leadId) => {
      const row = document.querySelector(`[data-native-review-lead="${leadId}"][data-native-review-key="claude:wp4-child"]`);
      window.__resolveOldNativePage = null;
      window.CTMNativeSubagentReview.open({ leadId, key: 'claude:wp4-child', trigger: row,
        child: { id: 'wp4-child', leadId, key: 'claude:wp4-child', provider: 'claude', label: 'Old child' },
        requestPage: () => new Promise((resolve) => { window.__resolveOldNativePage = resolve; }) });
    }, parentId);
    await expect.poll(() => page.evaluate(() => typeof window.__resolveOldNativePage)).toBe('function');
    await page.evaluate((leadId) => {
      const row = document.querySelector(`[data-native-review-lead="${leadId}"][data-native-review-key="codex:wp4-codex-child"]`);
      window.CTMNativeSubagentReview.open({ leadId, key: 'codex:wp4-codex-child', trigger: row,
        child: { id: 'wp4-codex-child', leadId, key: 'codex:wp4-codex-child', provider: 'codex', label: 'New child' },
        requestPage: () => Promise.resolve({ version: 1, readOnly: true, child: { id: 'wp4-codex-child', leadId, key: 'codex:wp4-codex-child', provider: 'codex', label: 'New child', model: 'gpt-5-codex', status: 'running' }, state: 'ready',
          messages: [{ id: 'current', role: 'assistant', text: 'Current switched transcript', timestamp: null, metadata: {} }], nextCursor: null,
          range: { startByte: 0, endByte: 28, snapshotBytes: 28 }, coverage: { skippedRecords: 0, malformedRecords: 0, partialTail: false, atSnapshotEnd: true } }) });
    }, parentId);
    await expect(page.locator('#native-subagent-review-pane')).toContainText('Current switched transcript');
    await page.evaluate(() => window.__resolveOldNativePage({ version: 1, readOnly: true,
      child: { id: 'wp4-child', leadId: 'wp4-parent', key: 'claude:wp4-child', provider: 'claude', label: 'Old child', model: 'claude-sonnet-5', status: 'done' }, state: 'ready',
      messages: [{ id: 'stale', role: 'assistant', text: 'Stale child transcript', timestamp: null, metadata: {} }], nextCursor: null,
      range: { startByte: 0, endByte: 21, snapshotBytes: 21 }, coverage: { skippedRecords: 0, malformedRecords: 0, partialTail: false, atSnapshotEnd: true } }));
    await expect(page.locator('#native-subagent-review-pane')).toContainText('Current switched transcript');
    await expect(page.locator('#native-subagent-review-pane')).not.toContainText('Stale child transcript');
    await page.evaluate(() => window.CTMNativeSubagentReview.close());
  });

  test('a worker whose parent is not visible renders flat with a tooltip and never disappears', async ({ page }) => {
    const { orphanWorkerId } = await seedSessions(page);

    const orphanRow = page.locator(`#session-list .session-item[data-session-id="${orphanWorkerId}"]`);
    await expect(orphanRow).toBeVisible();
    await expect(orphanRow).toHaveClass(/\bworker\b/);
    await expect(orphanRow).not.toHaveClass(/\bnested\b/);
    const title = await orphanRow.getAttribute('title');
    expect(title || '').toMatch(/^worker of /);
  });

  // A worker with an EMPTY parent is never a full session
  // row -- it renders compact inside the one "Workers without a lead" group.
  test('an empty-parent worker renders inside "Workers without a lead", never as a full session row', async ({ page }) => {
    await page.evaluate(() => {
      const now = Date.now();
      const area = document.getElementById('terminal-area');
      const id = 'wp4-leadless-worker';
      const container = document.createElement('div');
      container.id = 'term-' + id;
      container.className = 'term-container';
      area.appendChild(container);
      state.sessions.set(id, {
        id, _id: id,
        meta: { id, createdAt: now, lastActivity: now, lastPtyActivity: now, label: 'No lead worker', cmd: 'claude', agentType: 'claude', agentRole: 'worker', parentAgentSessionId: '' },
        container,
        writer: { queue: '', followMode: true, _userScrollLocked: false },
      });
      state.tabOrder = [id];
      state.activeTab = id;
      renderSessionList(true);
      renderTabs(true);
    });
    await revealSessionsSidebar(page);
    const toggle = page.locator('#session-list .worker-toggle[data-parent-id="__leadless__"]');
    await expect(toggle).toBeVisible();
    await expect(toggle).toContainText('Workers without a lead');
    const row = page.locator('#session-list .session-item[data-session-id="wp4-leadless-worker"]');
    await expect(row).toBeVisible();
    await expect(row).toHaveClass(/\bworker\b/);
    await expect(page.locator('#session-list .session-group[data-session-id="wp4-leadless-worker"]')).toHaveCount(0);
  });

  // The fixtures (seedCodexLeadWorkers, plus revealSessionsSidebar /
  // expandWorkerGroupFolds below) live in the sibling sidebar-worker-fold-helper.js, shared with
  // sidebar-worker-done-fold.spec.js.
  test('Codex-lead fixture nests two children under the parent (screenshot)', async ({ page }) => {
    const { parentId, workerAId, workerBId } = await seedCodexLeadWorkers(page, { idPrefix: 'wp6a' });
    await revealSessionsSidebar(page);

    await expect(page.locator(`#session-list .session-item[data-session-id="${parentId}"]`)).toBeVisible();
    const workerARow = page.locator(`#session-list .session-item[data-session-id="${workerAId}"]`);
    const workerBRow = page.locator(`#session-list .session-item[data-session-id="${workerBId}"]`);
    await expect(workerARow).toBeVisible();
    await expect(workerBRow).toBeVisible();
    await expect(workerARow).toHaveClass(/\bnested\b/);
    await expect(workerBRow).toHaveClass(/\bnested\b/);

    await page.locator('#session-list').screenshot({ path: test.info().outputPath('wp6-sidebar-worker-nesting.png') });
  });

  test('all-terminal parent collapses by default; toggle/arrow expands; persists across reload', async ({ page }) => {
    const idPrefix = 'wp6b1';
    const { parentId, workerAId } = await seedCodexLeadWorkers(page, { idPrefix, terminal: true });
    await revealSessionsSidebar(page);

    const toggle = page.locator(`#session-list .worker-toggle[data-parent-id="${parentId}"]`);
    const workerARow = page.locator(`#session-list .session-item[data-session-id="${workerAId}"]`);
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(toggle).toContainText('2 workers');
    await expect(toggle).toContainText('done');
    // Collapsed children are omitted from the render entirely, not merely hidden by CSS.
    await expect(workerARow).toHaveCount(0);

    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    // Expanding the group folds its two finished rows behind ONE collapsed "2 done"
    // sub-toggle, so the rows are still not rendered until that sub-toggle itself is opened.
    const doneFold = page.locator(`#session-list .worker-done-fold[data-parent-id="done:${parentId}"]`);
    await expect(doneFold).toBeVisible();
    await expect(doneFold).toHaveAttribute('aria-expanded', 'false');
    await expect(doneFold).toContainText('2 done');
    await expect(workerARow).toHaveCount(0);

    await doneFold.click();
    await expect(doneFold).toHaveAttribute('aria-expanded', 'true');
    await expect(workerARow).toBeVisible();

    // A toggle whose html signature changes (aria-expanded/arrow/label) is replaced, not
    // patched in place (_patchKeyedSessionList), which drops DOM focus -- refocus by locator
    // before each key so the keydown lands on the live node instead of nothing/body.
    await toggle.focus();
    await page.keyboard.press('ArrowLeft');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    // Collapsing the whole group removes the sub-toggle too.
    await expect(page.locator(`#session-list .worker-done-fold[data-parent-id="done:${parentId}"]`)).toHaveCount(0);
    await toggle.focus();
    await page.keyboard.press('ArrowRight');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    // The 'done:' fold state is remembered independently of the group toggle.
    await expect(page.locator(`#session-list .worker-done-fold[data-parent-id="done:${parentId}"]`)).toHaveAttribute('aria-expanded', 'true');

    // Persistence: ui_worker_expanded_parents round-trips through the real /ctm-dev backend
    // (savePref/loadPrefs), keyed by parent id -- re-seeding the SAME parent id after a fresh
    // boot must come back expanded without another click.
    await openCTM(page);
    await seedCodexLeadWorkers(page, { idPrefix, terminal: true });
    await revealSessionsSidebar(page);
    const toggleAfterReload = page.locator(`#session-list .worker-toggle[data-parent-id="${parentId}"]`);
    await expect(toggleAfterReload).toHaveAttribute('aria-expanded', 'true');
    // The sub-toggle's own 'done:'+parentId state rode the same pref back, so the folded
    // rows are open again after the reload.
    await expect(page.locator(`#session-list .worker-done-fold[data-parent-id="done:${parentId}"]`)).toHaveAttribute('aria-expanded', 'true');
    await expect(workerARow).toBeVisible();
  });

  test('a failed terminal child is called out in the aggregate label', async ({ page }) => {
    const { parentId } = await seedCodexLeadWorkers(page, { idPrefix: 'wp6b2', terminal: true, failed: true });
    await revealSessionsSidebar(page);
    const toggle = page.locator(`#session-list .worker-toggle[data-parent-id="${parentId}"]`);
    await expect(toggle).toHaveClass(/has-failed/);
    await expect(toggle).toContainText('failed');
  });

  test('child row DOM is exactly dot, icon, label, model-chip, status-tag, close', async ({ page }) => {
    const { workerAId } = await seedCodexLeadWorkers(page, { idPrefix: 'wp6c' });
    await revealSessionsSidebar(page);
    const row = page.locator(`#session-list .session-item[data-session-id="${workerAId}"]`);
    await expect(row.locator('.dot')).toHaveCount(1);
    await expect(row.locator('.provider-icon')).toHaveCount(1);
    await expect(row.locator('.label')).toHaveCount(1);
    await expect(row.locator('.model-chip')).toHaveCount(1);
    await expect(row.locator('.status-tag')).toHaveCount(1);
    await expect(row.locator('.close-btn')).toHaveCount(1);
    await expect(row.locator('.worker-badge')).toHaveCount(0);
    await expect(row.locator('.branch-badge, .worktree-badge, .fork-badge, .prompt-badge, .agent-badge, [class*="lifecycle"], [class*="owner-chip"], [class*="memory-chip"]')).toHaveCount(0);
    const childCount = await row.evaluate((el) => el.children.length);
    expect(childCount).toBe(6);
  });

  // A server-side stamp (server.js _sessionPayload) is read by the existing
  // surfacePreferenceFromSession() consumer (public/js/memda-session.js) -- zero client
  // change. This proves the client honours whatever the payload sends: a worker meta with
  // surfacePreference: 'conv' opens the Conv view on first activation, and Term stays
  // selectable via the toggle -- the same consumer path a real server payload drives.
  test('a worker session with surfacePreference "conv" opens Conv on activation; Term stays selectable', async ({ page }) => {
    const { workerAId } = await seedCodexLeadWorkers(page, { idPrefix: 'wp6d' });
    await page.evaluate((id) => {
      const s = state.sessions.get(id);
      s.meta.surfacePreference = 'conv';
    }, workerAId);

    const surfaceView = await page.evaluate((id) => {
      if (typeof activateTab === 'function') activateTab(id);
      const s = state.sessions.get(id);
      return s.memdaState ? s.memdaState.surfaceView : (window.surfacePreferenceFromSession ? window.surfacePreferenceFromSession(s) : null);
    }, workerAId);
    expect(surfaceView).toBe('conv');

    const termToggleVisible = await page.evaluate((id) => {
      const s = state.sessions.get(id);
      return typeof _sessionSurfaceIds === 'function' ? _sessionSurfaceIds(id).includes('cli') : true;
    }, workerAId);
    expect(termToggleVisible).toBe(true);
  });
  // Worker exit and retire behaviour.
  // seedRetire builds sessions from defs [{id, role?, parent?, terminal?, exited?, label?}].
  function seedRetire(page, defs, activeTab) {
    return page.evaluate(({ defs, activeTab }) => {
      const now = Date.now();
      const area = document.getElementById('terminal-area');
      // The dev server knows none of these seeds: park live `sessions` frames so one cannot prune
      // them mid-test; tests simulate the frame they want via window.__realOnSessionsList.
      if (!window.__realOnSessionsList) {
        window.__realOnSessionsList = onSessionsList;
        onSessionsList = () => undefined;
      }
      for (const d of defs) {
        const container = document.createElement('div');
        container.id = 'term-' + d.id;
        container.className = 'term-container';
        area.appendChild(container);
        const meta = { id: d.id, createdAt: now, lastActivity: now, lastPtyActivity: now, label: d.label || d.id, cmd: 'claude', agentType: 'claude' };
        if (d.role) { meta.agentRole = d.role; meta.parentAgentSessionId = d.parent || ''; meta.workerTerminal = !!d.terminal; }
        const s = { id: d.id, _id: d.id, meta, container, writer: { queue: '', followMode: true, _userScrollLocked: false } };
        if (d.exited) s._exited = true;
        state.sessions.set(d.id, s);
      }
      state.tabOrder = defs.map(d => d.id);
      state.activeTab = activeTab || defs[0].id;
      renderSessionList(true);
      renderTabs(true);
    }, { defs, activeTab });
  }

  function frameRow(id, extra = {}) {
    return { id, label: id, cmd: 'claude', agentType: 'claude', createdAt: Date.now(), lastActivity: Date.now(), ...extra };
  }

  test('an unlisted exited worker is dropped (no ghost); an unlisted exited shell is preserved', async ({ page }) => {
    const L = 'wp2a-lead', A = 'wp2a-a', B = 'wp2a-b', SH = 'wp2a-shell';
    await seedRetire(page, [
      { id: L }, { id: A, role: 'worker', parent: L, terminal: true, exited: true },
      { id: B, role: 'worker', parent: L, terminal: true, exited: true },
      { id: SH, exited: true },
    ]);
    await revealSessionsSidebar(page);
    await page.evaluate(({ L, B }) => window.__realOnSessionsList({ sessions: [
      { id: L, label: L, cmd: 'claude', agentType: 'claude' },
      { id: B, label: B, cmd: 'claude', agentType: 'claude', agentRole: 'worker', parentAgentSessionId: L, workerTerminal: true },
    ] }), { L, B });
    await expect(page.locator(`#session-list .session-item[data-session-id="${A}"]`)).toHaveCount(0);
    const st = await page.evaluate((A) => ({ has: state.sessions.has(A), order: state.tabOrder.includes(A) }), A);
    expect(st).toEqual({ has: false, order: false });
    expect(await page.evaluate((SH) => state.sessions.has(SH), SH)).toBe(true);
    await expect(page.locator(`#session-list .worker-toggle[data-parent-id="${L}"]`)).toContainText('1 worker · done');
  });

  test('a dropped active worker hands the active tab to its lead and removes its terminal', async ({ page }) => {
    const L = 'wp2b-lead', A = 'wp2b-a';
    await seedRetire(page, [{ id: L }, { id: A, role: 'worker', parent: L, terminal: true, exited: true }], A);
    await page.evaluate((L) => window.__realOnSessionsList({ sessions: [{ id: L, label: L, cmd: 'claude', agentType: 'claude' }] }), L);
    expect(await page.evaluate(() => state.activeTab)).toBe(L);
    await expect(page.locator(`#term-${A}`)).toHaveCount(0);
  });

  test('a finished worker x retires without a dialog; a live worker x confirms and kills', async ({ page }) => {
    const L = 'wp2c-lead', B = 'wp2c-b', C = 'wp2c-c';
    await seedRetire(page, [
      { id: L }, { id: B, role: 'worker', parent: L, terminal: true, exited: true },
      { id: C, role: 'worker', parent: L, terminal: false },
    ]);
    await revealSessionsSidebar(page);
    const posts = [];
    await page.route('**/api/sessions/workers/retire', async (route) => {
      posts.push(route.request().postDataJSON());
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ retired: [B], refused: [] }) });
    });
    // The per-row x route is unchanged, but B is terminal so its row folds until opened.
    await expandWorkerGroupFolds(page, L);
    let dialogs = 0;
    page.on('dialog', async (d) => {
      dialogs++;
      if (d.type() === 'confirm' && dialogs === 1 && posts.length === 1 && liveClicked) await d.accept(); else await d.dismiss();
    });
    let liveClicked = false;
    await page.locator(`#session-list .session-item[data-session-id="${B}"]`).hover();
    await page.locator(`#session-list .session-item[data-session-id="${B}"] .close-btn`).click();
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0]).toEqual({ ids: [B] });
    expect(dialogs).toBe(0);

    await page.evaluate(() => { window.__sent = []; const orig = send; send = (m) => { window.__sent.push(m); return orig(m); }; });
    liveClicked = true;
    await page.locator(`#session-list .session-item[data-session-id="${C}"]`).hover();
    await page.locator(`#session-list .session-item[data-session-id="${C}"] .close-btn`).click();
    await expect.poll(() => dialogs).toBe(1);
    expect(await page.evaluate(() => window.__sent.filter(m => m && m.type === 'kill'))).toEqual([{ type: 'kill', id: C }]);
    expect(posts.length).toBe(1);
  });

  test('"Clear N finished" retires by lead; absent with 0 finished; leadless posts ids', async ({ page }) => {
    const L = 'wp2d-lead', L2 = 'wp2d-lead2';
    await seedRetire(page, [
      { id: L }, { id: 'wp2d-f1', role: 'worker', parent: L, terminal: true, exited: true },
      { id: 'wp2d-f2', role: 'worker', parent: L, terminal: true, exited: true },
      { id: 'wp2d-live', role: 'worker', parent: L, terminal: false },
      { id: L2 }, { id: 'wp2d-l2w', role: 'worker', parent: L2, terminal: false },
    ]);
    await revealSessionsSidebar(page);
    const posts = [];
    await page.route('**/api/sessions/workers/retire', async (route) => {
      posts.push(route.request().postDataJSON());
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ retired: [], refused: [] }) });
    });
    const toggle = page.locator(`#session-list .worker-toggle[data-parent-id="${L}"]`);
    await expect(toggle).toContainText('Clear 2 finished');
    await expect(page.locator(`#session-list .worker-toggle[data-parent-id="${L2}"] .worker-clear`)).toHaveCount(0);
    await toggle.locator('.worker-clear').click();
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0]).toEqual({ lead: L });
    await expect(toggle).toHaveAttribute('aria-expanded', 'true'); // the button did not toggle the group
  });

  test('the leadless group "Clear 1 finished" posts the finished ids', async ({ page }) => {
    const LL = 'wp2d-leadless';
    await seedRetire(page, [{ id: LL, role: 'worker', parent: '', terminal: true, exited: true }]);
    await revealSessionsSidebar(page);
    const posts = [];
    await page.route('**/api/sessions/workers/retire', async (route) => {
      posts.push(route.request().postDataJSON());
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ retired: [], refused: [] }) });
    });
    await page.locator('#session-list .worker-toggle[data-parent-id="__leadless__"] .worker-clear').click();
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0]).toEqual({ ids: [LL] });
  });

  // Activating an
  // EXITED routed worker opens the shared read-only viewer against the worker's OWN transcript
  // route -- /api/sessions/<workerId>/worker-transcript/messages -- instead of creating an empty
  // xterm for that id. Every test below serves that route from the spec (the dev server's real
  // sessions are irrelevant; seedRetire parks live `sessions` frames so a real frame cannot prune
  // the seeds mid-test).
  function workerTranscriptBody(workerId, {
    provider = 'claude', label = null, text = 'Worker transcript marker page 1',
    model = 'claude-sonnet-5', status = 'Exited',
  } = {}) {
    return {
      version: 1, readOnly: true,
      child: { leadId: workerId, key: `${provider}:${workerId}`, id: workerId, provider, label, model, status },
      state: 'ready',
      messages: [{
        id: 'w-page-1', role: 'assistant', text, timestamp: '2026-10-17T02:00:00.000Z',
        metadata: { v: 1, kind: 'reasoning' },
      }],
      nextCursor: null,
      range: { startByte: 0, endByte: 53, snapshotBytes: 53 },
      coverage: { skippedRecords: 0, malformedRecords: 0, partialTail: false, atSnapshotEnd: true },
    };
  }

  function workerReviewTabId(workerId, provider = 'claude') {
    return `native-review:${encodeURIComponent(workerId)}:${encodeURIComponent(`${provider}:${workerId}`)}`;
  }

  // A group holding only terminal workers renders collapsed, so its rows are not in the
  // DOM until the toggle is expanded -- exactly the state a real retired worker group opens in.
  // expandWorkerGroupFolds (the group toggle AND its "N done" sub-toggle) is the shared
  // sidebar-worker-fold-helper.js definition required at the top of this file.
  async function expandWorkerRowGroup(page, workerId) {
    const parentId = await page.evaluate((id) => state.sessions.get(id)?.meta?.parentAgentSessionId || '', workerId);
    await expandWorkerGroupFolds(page, parentId);
  }

  test('(worker): clicking an exited worker row opens its own transcript, never a worker xterm', async ({ page }) => {
    const L = 'wp1a-lead', W = 'wp1a-worker';
    const requests = [];
    await page.route('**/worker-transcript/messages*', async (route) => {
      const url = new URL(route.request().url());
      requests.push({ pathname: url.pathname, cursor: url.searchParams.get('cursor'), hasCursor: url.searchParams.has('cursor') });
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(workerTranscriptBody(W)) });
    });
    await seedRetire(page, [
      { id: L, label: 'Delegated worker campaign' },
      { id: W, role: 'worker', parent: L, terminal: true, exited: true, label: 'Fix the flaky test' },
    ]);
    await revealSessionsSidebar(page);
    await expandWorkerRowGroup(page, W);
    await page.locator(`#session-list .session-item[data-session-id="${W}"] .label`).click();

    const pane = page.locator('#native-subagent-review-pane');
    await expect(pane).toBeVisible();
    // The worker route carries no label of its own, so the tab's own sidebar label is shown.
    await expect(pane.locator('#native-subagent-review-title')).toHaveText('Fix the flaky test');
    await expect(pane).toContainText('Worker transcript marker page 1');
    // The worker transcript is the SAME conversation log — a turn section, never a raw row.
    await expect(pane.locator('.native-review-content section.prompt-turn')).toHaveCount(1);
    await expect(pane.locator('details.native-review-raw, .native-review-source')).toHaveCount(0);
    await expect(page.locator('dialog#native-subagent-review')).toHaveCount(0);
    expect(requests).toEqual([{ pathname: `/api/sessions/${W}/worker-transcript/messages`, cursor: null, hasCursor: false }]);

    // No xterm was created for the worker id, and the review tab -- not the session -- is active.
    const after = await page.evaluate((id) => ({
      hasTerm: Boolean(state.sessions.get(id)?.term),
      activeTab: state.activeTab,
    }), W);
    expect(after.hasTerm).toBe(false);
    expect(after.activeTab).toBe(workerReviewTabId(W));
    await expect(page.locator('#tabbar .native-review-tab')).toHaveCount(1);
    await pane.screenshot({ path: test.info().outputPath('wp1-worker-transcript-desktop.png') });
    await page.locator('#session-list').screenshot({ path: test.info().outputPath('wp1-worker-transcript-sidebar.png') });
  });

  test('(worker): the review tab takes the worker row index and the worker id leaves the tab order', async ({ page }) => {
    const L = 'wp1b-lead', W = 'wp1b-worker', OTHER = 'wp1b-other';
    await page.route('**/worker-transcript/messages*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(workerTranscriptBody(W)) });
    });
    await seedRetire(page, [
      { id: L, label: 'Delegated worker campaign' },
      { id: W, role: 'worker', parent: L, terminal: true, exited: true, label: 'Fix the flaky test' },
      { id: OTHER, label: 'Unrelated session' },
    ]);
    await revealSessionsSidebar(page);
    await expandWorkerRowGroup(page, W);
    await page.locator(`#session-list .session-item[data-session-id="${W}"] .label`).click();
    await expect(page.locator('#native-subagent-review-pane')).toBeVisible();

    const order = await page.evaluate(() => state.tabOrder.slice());
    expect(order).toHaveLength(3); // one tab replaced the row -- never a second, duplicate tab
    expect(order.filter((id) => id === W)).toEqual([]);
    const reviewTabs = order.filter((id) => id.startsWith('native-review:'));
    expect(reviewTabs).toHaveLength(1);
    expect(reviewTabs[0]).toBe(workerReviewTabId(W));
    expect(order.indexOf(reviewTabs[0])).toBe(1); // the worker row's own index
    await expect(page.locator('#tabbar .native-review-tab')).toHaveCount(1);
  });

  test('(worker): a live worker still activates its terminal, never the viewer', async ({ page }) => {
    const L = 'wp1c-lead', W = 'wp1c-live';
    const requests = [];
    await page.route('**/worker-transcript/messages*', async (route) => {
      requests.push(route.request().url());
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(workerTranscriptBody(W)) });
    });
    await seedRetire(page, [
      { id: L, label: 'Delegated worker campaign' },
      { id: W, role: 'worker', parent: L, terminal: false, label: 'Live worker' },
    ]);
    await revealSessionsSidebar(page);
    // The predicate itself refuses a live worker (no side effects) ...
    expect(await page.evaluate((id) => window.CTMNativeSubagentReview.openWorker(id), W)).toBe(false);
    // ... and the ordinary activation path is untouched: the session becomes active, no viewer.
    await page.locator(`#session-list .session-item[data-session-id="${W}"] .label`).click();
    await expect(page.locator('#native-subagent-review-pane')).toBeHidden();
    await expect.poll(() => page.evaluate(() => state.activeTab)).toBe(W);
    expect(requests).toEqual([]);
    expect(await page.evaluate(() => state.tabOrder.filter((id) => id.startsWith('native-review:')))).toEqual([]);
  });

  test('(worker): "Parent: <lead>" opens the lead session and closes the viewer', async ({ page }) => {
    const L = 'wp1d-lead', W = 'wp1d-worker';
    await page.route('**/worker-transcript/messages*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(workerTranscriptBody(W)) });
    });
    await seedRetire(page, [
      { id: L, label: 'Delegated worker campaign' },
      { id: W, role: 'worker', parent: L, terminal: true, exited: true, label: 'Fix the flaky test' },
    ]);
    await revealSessionsSidebar(page);
    await expandWorkerRowGroup(page, W);
    await page.locator(`#session-list .session-item[data-session-id="${W}"] .label`).click();

    const pane = page.locator('#native-subagent-review-pane');
    await expect(pane.locator('.native-review-parent')).toHaveText('Parent: Delegated worker campaign');
    await pane.locator('.native-review-subtitle [data-review-parent]').click();
    await expect(page.locator('#native-subagent-review-pane')).toBeHidden();
    await expect.poll(() => page.evaluate(() => state.activeTab)).toBe(L);
  });

  test('(worker): the worker review tab is removed when the worker leaves the session list', async ({ page }) => {
    const L = 'wp1e-lead', W = 'wp1e-worker';
    await page.route('**/worker-transcript/messages*', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(workerTranscriptBody(W)) });
    });
    await seedRetire(page, [
      { id: L, label: 'Delegated worker campaign' },
      { id: W, role: 'worker', parent: L, terminal: true, exited: true, label: 'Fix the flaky test' },
    ]);
    await revealSessionsSidebar(page);
    await expandWorkerRowGroup(page, W);
    await page.locator(`#session-list .session-item[data-session-id="${W}"] .label`).click();
    await expect(page.locator('#tabbar .native-review-tab')).toHaveCount(1);

    // The server frame the retire path sends: the worker is gone from the list.
    await page.evaluate(({ L }) => window.__realOnSessionsList({
      sessions: [{ id: L, label: L, cmd: 'claude', agentType: 'claude' }],
    }), { L });

    await expect(page.locator('#tabbar .native-review-tab')).toHaveCount(0);
    expect(await page.evaluate(() => state.tabOrder.filter((id) => id.startsWith('native-review:')))).toEqual([]);
    await expect(page.locator('#native-subagent-review-pane')).toBeHidden();
  });

  test('(worker): 404 and 503 map to the worker copy, and Retry re-fetches', async ({ page }) => {
    const L = 'wp1f-lead', W = 'wp1f-worker';
    const requests = [];
    let mode = 'missing';
    await page.route('**/worker-transcript/messages*', async (route) => {
      requests.push(route.request().url());
      if (mode === 'missing') {
        mode = 'unavailable';
        await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: { code: 'child_not_found', message: 'raw server text that must never render' } }) });
        return;
      }
      if (mode === 'unavailable') {
        mode = 'ready';
        await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'review_unavailable', message: 'raw server text that must never render' } }) });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(workerTranscriptBody(W)) });
    });
    await seedRetire(page, [
      { id: L, label: 'Delegated worker campaign' },
      { id: W, role: 'worker', parent: L, terminal: true, exited: true, label: 'Fix the flaky test' },
    ]);
    await revealSessionsSidebar(page);
    await expandWorkerRowGroup(page, W);
    await page.locator(`#session-list .session-item[data-session-id="${W}"] .label`).click();

    const pane = page.locator('#native-subagent-review-pane');
    await expect(pane.locator('.native-review-error')).toHaveText('No transcript is recorded for this worker.');
    await expect(pane).not.toContainText('raw server text');
    await pane.locator('[data-review-retry]').click();
    await expect(pane.locator('.native-review-error')).toHaveText("This worker's transcript is currently unavailable. Retry when ready.");
    await pane.locator('[data-review-retry]').click();
    await expect(pane).toContainText('Worker transcript marker page 1');
    await expect(pane.locator('.native-review-error')).toHaveCount(0);
    expect(requests).toHaveLength(3);
    await expect(pane.locator('.native-review-subtitle')).toContainText('Claude · claude-sonnet-5 · Exited');
  });
});

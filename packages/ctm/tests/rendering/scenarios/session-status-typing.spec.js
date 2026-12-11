'use strict';

const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

function fakeCodexNodePath() {
  const target = path.join(os.tmpdir(), 'ctm-status-typing-fake-codex-node');
  try { fs.unlinkSync(target); } catch {}
  fs.symlinkSync(process.execPath, target);
  return target;
}

// Count only verdicts from an explicit list request. The request follows typing on the
// same ordered WebSocket, so an unrelated heartbeat cannot release the barrier.
// Install once per page; applyStatusRow receives (session, row, options).
async function installStatusVerdictCounter(page) {
  await page.evaluate(() => {
    if (window.__ctmVerdictCounts) return;
    const original = window.applyStatusRow;
    if (typeof original !== 'function') throw new Error('applyStatusRow is not a global');
    const counts = Object.create(null);
    window.applyStatusRow = function (session, ...rest) {
      const id = session && (session.id || session._id);
      if (id && rest[1]?.list) counts[id] = (counts[id] || 0) + 1;
      return original.call(this, session, ...rest);
    };
    window.__ctmVerdictCounts = counts;
  });
}

async function statusVerdictCount(page, sessionId) {
  return page.evaluate((sid) => Number(window.__ctmVerdictCounts?.[sid] || 0), sessionId);
}

async function waitForNextStatusVerdict(page, sessionId, before) {
  await page.evaluate(() => window._ctmState.ws.send(JSON.stringify({ type: 'list' })));
  await page.waitForFunction(({ sid, count }) => Number(window.__ctmVerdictCounts?.[sid] || 0) > count,
    { sid: sessionId, count: before });
}

test.describe('session status while typing at a prompt', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
    await installStatusVerdictCounter(page);
  });

  // This test's earlier title read "unsubmitted prompt typing stays Waiting in sidebar and Sessions
  // overview". The old test pinned a CLIENT-derived Waiting for a plain shell prompt (_waitingForInput + local ladder).
  // The client now renders the server verdict row, and the ledger's verdict for a shell at its prompt
  // is idle (reason idle:no-agent). What must stay true is the invariant the old test protected:
  // typing at a prompt never flips the session to Running, on the sidebar or in the overview.
  test('unsubmitted prompt typing stays Idle (never Running) in sidebar and Sessions overview', async ({ page }) => {
    test.setTimeout(70000);

    const sessionId = await createSession(page, 'sh', [
      '-lc',
      'printf "$ "; while IFS= read -r line; do printf "\\ngot:%s\\n$ " "$line"; done',
    ]);

    // Every wait phase is a named `test.step`, so a test-level timeout (or a predicate failure) names the
    // step that was pending instead of only the `page.waitForFunction` call. No timeout changes -- labels only.
    await test.step('wait: the shell prints its first prompt', () => waitForTerminalOutput(page, '$', { sessionId }));

    await test.step('wait: the session holds the server idle verdict row', () => page.waitForFunction(function sessionHoldsIdleVerdict(sid) {
      const s = window._ctmState.sessions.get(sid);
      return !!(s && s._statusRow && s._statusRow.status === 'idle' && window.getSessionStatus(s).cls === 'idle');
    }, sessionId));

    const verdictsBeforeTyping = await statusVerdictCount(page, sessionId);
    await test.step('type the unsubmitted prompt', () => page.keyboard.type('draft', { delay: 40 }));

    const immediateSidebarStatus = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      const item = document.querySelector(`.session-item[data-session-id="${sid}"] .status-tag`);
      return {
        computed: window.getSessionStatus(s).cls,
        tag: item ? item.textContent.trim() : '',
      };
    }, sessionId);

    expect(immediateSidebarStatus).toMatchObject({ computed: 'idle', tag: 'Idle' });

    // Request a server list after typing and wait for its applied verdict.
    await test.step('wait: the requested server list verdict', () => waitForNextStatusVerdict(page, sessionId, verdictsBeforeTyping));

    const sidebarStatus = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      const item = document.querySelector(`.session-item[data-session-id="${sid}"] .status-tag`);
      return {
        computed: window.getSessionStatus(s).cls,
        tag: item ? item.textContent.trim() : '',
        liveStatus: s._serverLiveStatus || s.meta?.liveStatus || '',
      };
    }, sessionId);

    expect(sidebarStatus).toMatchObject({ computed: 'idle', tag: 'Idle' });
    expect(sidebarStatus.liveStatus).not.toBe('running');

    await test.step('open the Sessions overview and refresh the standup', async () => {
      await page.click('#tabbar .sessions-overview-tab');
      await page.waitForSelector('#standup-dashboard');
      await page.click('[data-standup-action="refresh"]');
    });

    const commandCard = await test.step('wait: the standup card for the session after refresh', () => page.waitForFunction(function standupCardForSession(sid) {
      const cards = Array.from(document.querySelectorAll('.standup-card'));
      for (const card of cards) {
        const button = card.querySelector(`[data-session-id="${sid}"]`);
        if (!button) continue;
        return {
          lane: card.closest('.standup-lane')?.dataset.lane || '',
          status: card.querySelector('.standup-badge')?.textContent.trim() || '',
        };
      }
      return null;
    }, sessionId));

    const card = await commandCard.jsonValue();
    expect(card.lane).not.toBe('running');
    expect(card.status).not.toBe('running');
  });

  test('unsubmitted Codex composer typing stays Idle until submitted', async ({ page }) => {
    test.setTimeout(70000);

    const fakeCodexNode = fakeCodexNodePath();
    const sessionId = await createSession(page, fakeCodexNode, ['-e', `
      let line = '';
      function draw() {
        process.stdout.write('\\x1b[?2026h\\x1b[2J\\x1b[2;1H› ' + line + '\\x1b[4;1Hgpt-5.5 xhigh fast · ~/tmp\\x1b[?2026l');
      }
      draw();
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.on('data', (buf) => {
        const raw = buf.toString('utf8');
        if (raw.includes('\\r') || raw.includes('\\n')) {
          process.stdout.write('\\nRUN_STARTED\\n');
          return;
        }
        line += raw.replace(/[\\x00-\\x1f\\x7f]/g, '');
        draw();
      });
      setInterval(() => {}, 60000);
    `]);

    await waitForTerminalOutput(page, 'gpt-5.5', { sessionId });
    await page.waitForFunction((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return !!(s && window.getSessionStatus(s).cls === 'idle');
    }, sessionId);

    await page.locator(`[id="term-${sessionId}"] .xterm-screen`).click({ position: { x: 24, y: 36 } });
    const verdictsBeforeTyping = await statusVerdictCount(page, sessionId);
    await page.keyboard.type('Explain this codebase', { delay: 20 });

    const immediate = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      const item = document.querySelector(`.session-item[data-session-id="${sid}"] .status-tag`);
      return {
        computed: window.getSessionStatus(s).cls,
        tag: item ? item.textContent.trim() : '',
        liveStatus: s._serverLiveStatus || s.meta?.liveStatus || '',
      };
    }, sessionId);

    expect(immediate.computed, JSON.stringify(immediate)).toBe('idle');
    // The ledger has seen no agent close for a fresh Codex composer, so the verdict is
    // unknown (rendered grey "Unknown" on the idle class), never Running.
    if (immediate.tag) expect(['Idle', 'Unknown']).toContain(immediate.tag);

    // Use the same ordered server-list barrier after typing.
    await waitForNextStatusVerdict(page, sessionId, verdictsBeforeTyping);

    const afterHeartbeat = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      const item = document.querySelector(`.session-item[data-session-id="${sid}"] .status-tag`);
      return {
        computed: window.getSessionStatus(s).cls,
        tag: item ? item.textContent.trim() : '',
        liveStatus: s._serverLiveStatus || s.meta?.liveStatus || '',
      };
    }, sessionId);

    expect(afterHeartbeat.computed, JSON.stringify(afterHeartbeat)).toBe('idle');
    if (afterHeartbeat.tag) expect(['Idle', 'Unknown']).toContain(afterHeartbeat.tag);
    expect(afterHeartbeat.liveStatus).not.toBe('running');
  });

  test('stream status changes do not full-refresh active terminal while typing', async ({ page }) => {
    test.setTimeout(100000);

    const activeId = await createSession(page, 'sh', [
      '-lc',
      'printf "$ "; while IFS= read -r line; do printf "\\ngot:%s\\n$ " "$line"; done',
    ]);
    await waitForTerminalOutput(page, '$', { sessionId: activeId });

    await page.evaluate(() => {
      currentActiveSort = 'by_activity';
      renderSessionList(true);
    });

    await page.locator(`[id="term-${activeId}"] .xterm-screen`).click({ position: { x: 20, y: 30 } });
    await page.keyboard.type('draft', { delay: 25 });

    await page.evaluate(() => {
      window.__statusRefreshProbe = {
        renderSessionListCalls: 0,
        renderTabsCalls: 0,
        fitCalls: 0,
        gateArmCalls: 0,
      };
      const originalRenderSessionList = renderSessionList;
      const originalRenderTabs = renderTabs;
      const originalFit = _fitTerminalPreservingViewport;
      // The input-safe gate (index.html:27477) re-checks focus when its 1 s timer fires and either
      // re-arms or commits. Counting its arms is how a case below waits for that retry to have
      // happened instead of sleeping through its window; `renderSessionListCalls` counts the
      // commits, so a case can wait for either outcome and then assert which one it was.
      const originalArm = _armStatusSensitiveSessionListRender;
      window.__statusRefreshProbe.originalArm = originalArm;
      _armStatusSensitiveSessionListRender = function(...args) {
        window.__statusRefreshProbe.gateArmCalls += 1;
        return originalArm.apply(this, args);
      };
      window.__restoreStatusRefreshProbe = () => {
        renderSessionList = originalRenderSessionList;
        renderTabs = originalRenderTabs;
        _fitTerminalPreservingViewport = originalFit;
        _armStatusSensitiveSessionListRender = originalArm;
      };
      renderSessionList = function(...args) {
        window.__statusRefreshProbe.renderSessionListCalls += 1;
        window.__statusRefreshProbe.lastCallAt = performance.now();
        return originalRenderSessionList.apply(this, args);
      };
      renderTabs = function(...args) {
        window.__statusRefreshProbe.renderTabsCalls += 1;
        window.__statusRefreshProbe.lastCallAt = performance.now();
        return originalRenderTabs.apply(this, args);
      };
      _fitTerminalPreservingViewport = function(...args) {
        window.__statusRefreshProbe.fitCalls += 1;
        window.__statusRefreshProbe.lastCallAt = performance.now();
        return originalFit.apply(this, args);
      };
      window.__statusRefreshProbe.installedAt = performance.now();
    });

    // Setup (session create / click / typing) can still have a server `sessions`
    // broadcast (200ms debounce) or a terminal fit in flight. Wait for quiescence
    // so only the status-change path is measured in the window below.
    await page.waitForFunction(() => {
      const probe = window.__statusRefreshProbe;
      if (_renderSessionListTimer || _streamChromeRenderTabsTimer) return false;
      return performance.now() - Math.max(probe.lastCallAt || 0, probe.installedAt) >= 500;
    }, null, { polling: 50 });
    await page.evaluate(() => {
      Object.assign(window.__statusRefreshProbe, { renderSessionListCalls: 0, renderTabsCalls: 0, fitCalls: 0, gateArmCalls: 0 });
    });

    try {
      await page.evaluate((sid) => {
        const s = window._ctmState.sessions.get(sid);
        s._waitingForInput = false;
        s._waitingForInputAt = 0;
        s._waitingReason = '';
        applyStatusRow(s, {
          status: 'running', statusReason: 'turn:status-test', verdictAt: Date.now(), statusTimestamp: Date.now(),
        });
        applyStreamStatus({
          sessionId: sid,
          status: 'running',
          timestamp: Date.now(),
          lastActivity: new Date().toISOString(),
        });
        queueStreamStatusRender();
      }, activeId);

      // Covers both the immediate 50ms stream render debounce and the deferred 1s full-reorder
      // retry. Both are events: wait until the gate has fired and re-armed (the retry deferred) or
      // has committed (a rebuild), then assert which of the two happened. As long as the active
      // terminal owns focus the retry must keep deferring instead of rebuilding the sidebar.
      await page.waitForFunction(() => {
        const probe = window.__statusRefreshProbe;
        return probe.gateArmCalls >= 2 || probe.renderSessionListCalls >= 1;
      });

      const probe = await page.evaluate((activeId) => {
        const active = document.activeElement;
        const row = document.querySelector(`.session-item[data-session-id="${CSS.escape(activeId)}"]`);
        return {
          ...window.__statusRefreshProbe,
          activeElementIsTerminal: !!(active && active.closest(`#term-${CSS.escape(activeId)} .xterm`)),
          sessionStatus: row?.querySelector('.status-tag')?.textContent?.trim() || '',
          computedStatus: getSessionStatus(window._ctmState.sessions.get(activeId))?.text || '',
        };
      }, activeId);

      expect(probe.activeElementIsTerminal).toBe(true);
      // The real shell is waiting at "$ ", so the server-authoritative heartbeat may
      // legitimately supersede the synthetic running event during this 1.25s window.
      // The visible incremental patch must track that verdict without rebuilding the list.
      expect(probe.sessionStatus, JSON.stringify(probe)).toBe(probe.computedStatus);
      expect(probe.renderSessionListCalls, JSON.stringify(probe)).toBe(0);
      expect(probe.renderTabsCalls, JSON.stringify(probe)).toBe(0);
      expect(probe.fitCalls, JSON.stringify(probe)).toBe(0);

      await page.keyboard.type('-after', { delay: 25 });
      await page.keyboard.press('Enter');
      await waitForTerminalOutput(page, 'got:draft-after', { sessionId: activeId });

      // Queue while the terminal owns focus, then cross a blur/refocus boundary before the
      // deferred callback fires. The callback must re-check current focus instead of committing
      // based on the stale focused state that existed when it was armed.
      await page.evaluate(() => {
        window.__statusRefreshProbe.renderSessionListCalls = 0;
        window.__statusRefreshProbe.renderTabsCalls = 0;
        window.__statusRefreshProbe.fitCalls = 0;
        window.__statusRefreshProbe.gateArmCalls = 0;
        const input = document.activeElement;
        scheduleInputSafeSessionListRender();
        input?.blur?.();
        input?.focus?.();
      });
      // The armed retry is the deadline the old 1.25 s sleep covered: wait for it to have fired
      // and re-armed (deferred) or to have committed, then assert it deferred.
      await page.waitForFunction(() => {
        const probe = window.__statusRefreshProbe;
        return probe.gateArmCalls >= 2 || probe.renderSessionListCalls >= 1;
      });
      expect(await page.evaluate(() => window.__statusRefreshProbe.renderSessionListCalls)).toBe(0);

      await page.locator('#topbar').click({ position: { x: 12, y: 12 } });
      await expect.poll(async () => page.evaluate(() => window.__statusRefreshProbe.renderSessionListCalls))
        .toBeGreaterThanOrEqual(1);
    } finally {
      await page.evaluate(() => {
        if (window.__restoreStatusRefreshProbe) window.__restoreStatusRefreshProbe();
      }).catch(() => {});
    }
  });

  test('ten status changes stay bounded with 200 indexed sessions while typing', async ({ page }) => {
    test.setTimeout(100000);

    const activeId = await createSession(page, 'sh', [
      '-lc',
      'printf "$ "; while IFS= read -r line; do printf "\\ngot:%s\\n$ " "$line"; done',
    ]);
    await waitForTerminalOutput(page, '$', { sessionId: activeId });
    await page.locator(`[id="term-${activeId}"] .xterm-screen`).click({ position: { x: 20, y: 30 } });

    // STUBBED frame feed that follows the amended contract: the server sends a session-activity
    // keepalive (`sessions: []`) at least every 9 s. Until the server half lands the real feed can go
    // silent for an idle session, which would flip the row Stale mid-test. With the real server this
    // stub is redundant (set CTM_RENDER_REAL_STATUS_FEED=1 to skip it).
    if (process.env.CTM_RENDER_REAL_STATUS_FEED !== '1') {
      await page.evaluate(() => {
        onSessionActivity({ sessions: [] });
        window.__statusKeepalive = setInterval(() => onSessionActivity({ sessions: [] }), 3000);
      });
    }

    await page.evaluate(() => {
      const list = document.getElementById('session-list');
      const tabbar = document.getElementById('tabbar');
      const tabHost = document.getElementById('tabbar-scroll') || tabbar;
      const rowFragment = document.createDocumentFragment();
      const tabFragment = document.createDocumentFragment();
      const ids = [];
      for (let index = 0; index < 199; index += 1) {
        const id = `status-scale-${index}`;
        ids.push(id);
        const session = { __statusScaleFixture: true, __status: 'idle', meta: { label: id } };
        window._ctmState.sessions.set(id, session);
        const row = document.createElement('div');
        row.className = 'session-item';
        row.dataset.sessionId = id;
        row.innerHTML = '<span class="status-tag idle">Idle</span>';
        rowFragment.appendChild(row);
        const tab = document.createElement('div');
        tab.className = 'tab';
        tab.dataset.sessionId = id;
        tabFragment.appendChild(tab);
      }
      list.appendChild(rowFragment);
      tabHost.appendChild(tabFragment);
      const originalGetSessionStatus = getSessionStatus;
      getSessionStatus = function(session) {
        if (session && session.__statusScaleFixture) {
          return { cls: session.__status, text: session.__status === 'running' ? 'Running' : 'Idle' };
        }
        return originalGetSessionStatus(session);
      };
      _rebuildSessionStatusRowIndex(list);
      _rebuildSessionStatusTabIndex(tabbar);

      // Count only scans made INSIDE refreshSessionStatusTags (the wrapper is armed around each
      // synchronous call). The concurrent typing echo / session events may legitimately re-render
      // the tab bar (renderTabs rebuilds the tab index) during the window; that is not status work.
      let rowFullScans = 0;
      let tabFullScans = 0;
      let armed = false;
      const originalRowQueryAll = list.querySelectorAll;
      const originalTabQueryAll = tabbar.querySelectorAll;
      list.querySelectorAll = function(...args) {
        if (armed) rowFullScans += 1;
        return originalRowQueryAll.apply(this, args);
      };
      tabbar.querySelectorAll = function(...args) {
        if (armed) tabFullScans += 1;
        return originalTabQueryAll.apply(this, args);
      };

      let runCount = 0;
      window.__statusScaleProbe = {
        ids,
        done: false,
        result: () => ({ rowFullScans, tabFullScans, runs: runCount }),
        cleanup() {
          list.querySelectorAll = originalRowQueryAll;
          tabbar.querySelectorAll = originalTabQueryAll;
          getSessionStatus = originalGetSessionStatus;
          for (const id of ids) {
            window._ctmState.sessions.delete(id);
            list.querySelector(`.session-item[data-session-id="${id}"]`)?.remove();
            tabbar.querySelector(`.tab[data-session-id="${id}"]`)?.remove();
          }
          _rebuildSessionStatusRowIndex(list);
          _rebuildSessionStatusTabIndex(tabbar);
        },
      };
      let cursor = 0;
      const run = () => {
        const id = ids[cursor * 17];
        const session = window._ctmState.sessions.get(id);
        session.__status = 'running';
        armed = true;
        try {
          refreshSessionStatusTags({
            sessionId: id,
            suppressFullRender: true,
            allowGroupedClassUpdate: true,
          });
        } finally {
          armed = false;
        }
        runCount += 1;
        cursor += 1;
        if (cursor < 10) setTimeout(run, 5);
        else window.__statusScaleProbe.done = true;
      };
      setTimeout(run, 0);
    });

    try {
      await page.keyboard.type('indexed-status-draft', { delay: 12 });
      await page.waitForFunction(() => window.__statusScaleProbe?.done === true);
      // The property is structural, not a stopwatch: ten status updates over 200 indexed sessions
      // must do no full scan of the row or tab index. The per-update p95/max that used to be
      // bounded here (old bounds 8 ms / 50 ms) are a latency objective, not a property of the
      // code, and are measured in tests-slow/slo-bench.test.js instead.
      const result = await page.evaluate(() => window.__statusScaleProbe.result());
      expect(result.runs).toBe(10);
      expect(result.rowFullScans, JSON.stringify(result)).toBe(0);
      expect(result.tabFullScans, JSON.stringify(result)).toBe(0);

      await page.keyboard.press('Enter');
      await waitForTerminalOutput(page, 'got:indexed-status-draft', { sessionId: activeId });
    } finally {
      await page.evaluate(() => window.__statusScaleProbe?.cleanup()).catch(() => {});
    }
  });
});

// @ts-check
const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

test.describe('Session tooltip freshness', () => {
  test('visible tooltip prioritizes the latest prompt and refreshes after live stream events', async ({ page }) => {
    await openCTM(page);

    const result = await page.evaluate(async () => {
      if (typeof showStreamTooltip !== 'function' || typeof handleStreamMessage !== 'function') {
        return { error: 'stream tooltip globals missing' };
      }

      const id = 'tooltip-freshness-regression';
      const agentId = 'agent-tooltip-freshness-regression';
      const list = document.getElementById('session-list');
      if (!list || typeof state === 'undefined' || !state.sessions) {
        return { error: 'session list or state missing' };
      }

      const row = document.createElement('div');
      row.className = 'session-item active running';
      row.dataset.sessionId = id;
      row.dataset.agent = 'codex';
      row.style.cssText = 'height:44px;display:flex;align-items:center;padding:0 12px;';
      row.textContent = 'Tooltip freshness';
      list.appendChild(row);

      state.sessions.set(id, {
        meta: {
          id,
          label: 'Tooltip freshness',
          agentSessionId: agentId,
          cmd: 'codex exec',
          lastActivity: Date.now(),
        },
        _streamStatus: 'running',
      });
      // The hover card reads status + age from the session ROW. The mocked
      // /summary below deliberately says 'waiting' for the first response: the pill must still
      // read Running, and the footer must show the row's agent-output age.
      applyStatusRow(state.sessions.get(id), {
        status: 'running', statusReason: 'turn:hook-start', verdictAt: Date.now(), statusTimestamp: Date.now(),
        lastAgentOutputAt: Date.now() - 2 * 60000,
      });

      const responses = [
        {
          status: 'waiting',
          currentTask: {
            text: 'Fix stale session tooltip summaries',
            source: 'latest-prompt',
            freshness: 'updating',
            confidence: 'medium',
            updatedAt: Date.now(),
          },
          aiSummary: {
            text: 'Reviewing Example vendor template handling',
            status: 'stale',
            model: 'mock:old',
            updatedAt: Date.now() - 60000,
          },
          progress: { bullets: [], phase: 'running' },
          turnCount: 2,
          lastActivity: Date.now(),
        },
        {
          status: 'running',
          currentTask: {
            text: 'Prioritize the newest user prompt in the tooltip',
            source: 'latest-prompt',
            freshness: 'updating',
            confidence: 'medium',
            updatedAt: Date.now(),
          },
          aiSummary: {
            text: 'Previous AI summary is still catching up',
            status: 'updating',
            model: 'mock:old',
            updatedAt: Date.now() - 30000,
          },
          progress: { bullets: [], phase: 'running' },
          turnCount: 3,
          lastActivity: Date.now(),
        },
      ];

      const originalFetch = window.fetch.bind(window);
      let calls = 0;
      window.fetch = async (url, opts) => {
        const textUrl = String(url);
        if (textUrl.includes(`/api/sessions/${encodeURIComponent(agentId)}/summary`)) {
          const body = responses[Math.min(calls++, responses.length - 1)];
          return new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return originalFetch(url, opts);
      };

      try {
        await showStreamTooltip(id, row, { noRefresh: true });
        const tooltip = document.getElementById('stream-tooltip');
        const firstText = tooltip ? tooltip.textContent || '' : '';

        handleStreamMessage({
          type: 'stream-event',
          ctmSessionId: id,
          sessionId: agentId,
          data: { type: 'user', text: 'Prioritize the newest user prompt in the tooltip' },
        });
        // Poll for the tooltip to actually pick up the latest prompt instead of
        // guessing a fixed settle delay — each poll tick is well under 250ms.
        await new Promise((resolve) => {
          const deadline = Date.now() + 2000;
          const tick = () => {
            const text = tooltip ? tooltip.textContent || '' : '';
            if (text.includes('Prioritize the newest user prompt in the tooltip') || Date.now() > deadline) return resolve();
            setTimeout(tick, 40);
          };
          tick();
        });
        const secondText = tooltip ? tooltip.textContent || '' : '';

        return {
          calls,
          visible: tooltip ? tooltip.style.display !== 'none' : false,
          firstText,
          secondText,
        };
      } finally {
        window.fetch = originalFetch;
        try { hideStreamTooltip(); } catch {}
        row.remove();
        state.sessions.delete(id);
      }
    });

    expect(result.error).toBeUndefined();
    expect(result.visible).toBe(true);
    expect(result.calls).toBeGreaterThanOrEqual(2);
    expect(result.firstText).toContain('Current Task');
    expect(result.firstText).toContain('Latest prompt');
    expect(result.firstText).toContain('Updating');
    expect(result.firstText).toContain('Fix stale session tooltip summaries');
    expect(result.firstText).toContain('Running');
    expect(result.firstText).not.toContain('Waiting');
    expect(result.firstText).toContain('Last agent output: 2m');
    expect(result.firstText).toContain('AI Summary');
    expect(result.firstText).toContain('Reviewing Example vendor template handling');
    expect(result.secondText).toContain('Prioritize the newest user prompt in the tooltip');
    expect(result.secondText).not.toContain('Fix stale session tooltip summaries');
  });

  test('session summary tooltip shows project name and path', async ({ page }) => {
    await openCTM(page);

    const result = await page.evaluate(async () => {
      if (typeof showStreamTooltip !== 'function') return { error: 'stream tooltip globals missing' };

      const id = 'tooltip-project-regression';
      const agentId = 'agent-tooltip-project-regression';
      const cwd = '/Users/example-tester/ws/project/.claude/worktrees/perf';
      const list = document.getElementById('session-list');
      if (!list || typeof state === 'undefined' || !state.sessions) return { error: 'session list or state missing' };

      const row = document.createElement('div');
      row.className = 'session-item active waiting';
      row.dataset.sessionId = id;
      row.dataset.agent = 'claude';
      row.style.cssText = 'height:44px;display:flex;align-items:center;padding:0 12px;';
      row.textContent = 'perf';
      list.appendChild(row);

      state.sessions.set(id, {
        meta: {
          id,
          label: 'perf',
          agentSessionId: agentId,
          cmd: 'claude',
          cwd,
          lastActivity: Date.now(),
        },
        _streamStatus: 'waiting',
      });

      const originalFetch = window.fetch.bind(window);
      window.fetch = async (url, opts) => {
        if (String(url).includes(`/api/sessions/${encodeURIComponent(agentId)}/summary`)) {
          return new Response(JSON.stringify({
            status: 'waiting',
            currentTask: {
              text: 'Update the settings panel and rerun the tests',
              source: 'latest-prompt',
              freshness: 'fresh',
              confidence: 'high',
              updatedAt: Date.now(),
            },
            progress: { bullets: [], phase: 'waiting' },
            turnCount: 6,
            lastActivity: Date.now(),
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return originalFetch(url, opts);
      };

      try {
        await showStreamTooltip(id, row, { noRefresh: true });
        const tooltip = document.getElementById('stream-tooltip');
        const project = tooltip ? tooltip.querySelector('.stream-tooltip-project') : null;
        return {
          tooltipText: tooltip ? tooltip.textContent || '' : '',
          projectText: project ? project.textContent || '' : '',
          projectTitle: project ? project.getAttribute('title') || project.title || '' : '',
          projectKind: project ? project.dataset.tooltipProject || '' : '',
          visible: tooltip ? tooltip.style.display !== 'none' : false,
        };
      } finally {
        window.fetch = originalFetch;
        if (typeof hideStreamTooltip === 'function') hideStreamTooltip();
        row.remove();
        state.sessions.delete(id);
      }
    });

    expect(result.error).toBeUndefined();
    expect(result.visible).toBe(true);
    expect(result.projectKind).toBe('worktree');
    expect(result.projectText).toContain('Project');
    expect(result.projectText).toContain('tools / perf');
    expect(result.projectText).toContain('~/ws/project/.claude/worktrees/perf');
    expect(result.projectTitle).toBe('/Users/example-tester/ws/project/.claude/worktrees/perf');
    expect(result.tooltipText.indexOf('Project')).toBeLessThan(result.tooltipText.indexOf('Current Task'));
  });

  test('session summary tooltip uses light theme surfaces and readable pills', async ({ page }) => {
    await openCTM(page);
    await page.evaluate(() => window.CTMTheme?.apply('light', { saveLocal: true }));
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');

    const result = await page.evaluate(async () => {
      if (typeof showStreamTooltip !== 'function') return { error: 'stream tooltip globals missing' };

      function rgba(value) {
        const match = String(value || '').match(/rgba?\(([^)]+)\)/);
        if (!match) return null;
        const parts = match[1].split(',').map((part) => Number(String(part).trim()));
        return {
          r: parts[0] || 0,
          g: parts[1] || 0,
          b: parts[2] || 0,
          a: Number.isFinite(parts[3]) ? parts[3] : 1,
        };
      }
      function mix(fg, bg) {
        const a = Number.isFinite(fg?.a) ? fg.a : 1;
        return {
          r: fg.r * a + bg.r * (1 - a),
          g: fg.g * a + bg.g * (1 - a),
          b: fg.b * a + bg.b * (1 - a),
          a: 1,
        };
      }
      function channel(v) {
        v /= 255;
        return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
      }
      function luminance(rgb) {
        return 0.2126 * channel(rgb.r) + 0.7152 * channel(rgb.g) + 0.0722 * channel(rgb.b);
      }
      function contrast(a, b) {
        const la = luminance(a);
        const lb = luminance(b);
        return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
      }

      const id = 'tooltip-light-theme-regression';
      const agentId = 'agent-tooltip-light-theme-regression';
      const list = document.getElementById('session-list');
      if (!list || typeof state === 'undefined' || !state.sessions) return { error: 'session list or state missing' };

      const row = document.createElement('div');
      row.className = 'session-item active running';
      row.dataset.sessionId = id;
      row.dataset.agent = 'codex';
      row.style.cssText = 'height:44px;display:flex;align-items:center;padding:0 12px;';
      row.textContent = 'Tooltip light mode';
      list.appendChild(row);

      state.sessions.set(id, {
        meta: {
          id,
          label: 'Tooltip light mode',
          agentSessionId: agentId,
          cmd: 'codex exec',
          lastActivity: Date.now(),
        },
        _streamStatus: 'running',
      });

      const originalFetch = window.fetch.bind(window);
      window.fetch = async (url, opts) => {
        if (String(url).includes(`/api/sessions/${encodeURIComponent(agentId)}/summary`)) {
          return new Response(JSON.stringify({
            status: 'running',
            currentTask: {
              text: 'Validate light theme session tooltip card.',
              source: 'latest-prompt',
              freshness: 'stale',
              confidence: 'medium',
              updatedAt: Date.now(),
            },
            aiSummary: {
              text: 'Summary text should remain readable in light mode.',
              status: 'stale',
              model: 'deepseek:deepseek-v4-pro',
              updatedAt: Date.now(),
            },
            progress: { bullets: ['Testing tooltip contrast.'], phase: 'running', updatedAt: Date.now() },
            turnCount: 3,
            lastActivity: Date.now(),
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return originalFetch(url, opts);
      };

      try {
        await showStreamTooltip(id, row, { noRefresh: true });
        const tooltip = document.getElementById('stream-tooltip');
        if (!tooltip) return { error: 'missing tooltip' };
        const tooltipStyle = getComputedStyle(tooltip);
        const bg = rgba(tooltipStyle.backgroundColor);
        const fg = rgba(tooltipStyle.color);
        const pillContrasts = Array.from(tooltip.querySelectorAll('.stream-tooltip-pill')).map((pill) => {
          const style = getComputedStyle(pill);
          const pillBg = mix(rgba(style.backgroundColor), bg);
          return contrast(rgba(style.color), pillBg);
        });
        return {
          theme: document.documentElement.dataset.theme,
          bg: tooltipStyle.backgroundColor,
          fg: tooltipStyle.color,
          bgLuminance: luminance(bg),
          textContrast: contrast(fg, bg),
          pillContrasts,
          text: tooltip.textContent || '',
        };
      } finally {
        window.fetch = originalFetch;
        try { hideStreamTooltip(); } catch {}
        row.remove();
        state.sessions.delete(id);
      }
    });

    expect(result.error).toBeUndefined();
    expect(result.theme).toBe('light');
    expect(result.text).toContain('Validate light theme session tooltip card.');
    expect(result.bgLuminance).toBeGreaterThan(0.92);
    expect(result.textContrast).toBeGreaterThanOrEqual(7);
    expect(Math.min(...result.pillContrasts)).toBeGreaterThanOrEqual(4.5);
  });
});

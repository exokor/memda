'use strict';

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
const { installConversationV4Mock } = require('../helpers/conversation-v4-mock');
installRenderIsolation(test);

test.describe('Conversation layout', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
    await installConversationV4Mock(page);
    // Every test in this file inserts an ad-hoc
    // `.term-container.active` host directly into `#terminal-area` without
    // going through a real session activation. `#terminal-area` is
    // `display:flex`, and EVERY visible child — `#welcome`, and whichever of
    // `#setup-panel`/`#models-panel`/etc. `openCTM`'s boot sequence leaves
    // `.active` — is `flex:1`, competing with the host for height. Real-
    // browser evidence: with `#setup-panel.active` still present, the ad-hoc
    // host measured `getBoundingClientRect().height === 0` (`#setup-panel`'s
    // real content refuses to shrink), which made `Selection.toString()` on a
    // range fully inside a validly-styled `.msg-text` return "" (:945) and put
    // `#setup-panel`'s real chrome (`.integration`, `#session-attachment-
    // tray`) on top of the ad-hoc card, blocking `card.hover()` (:11). A real
    // session activation hides/deactivates every one of these panels; do the
    // same here rather than patch each test's symptom individually.
    //
    // `.classList.remove('active')` alone is NOT enough
    // for `#setup-panel`/`#models-panel`/`#backups-panel`/`#worktrees-panel` —
    // there is no CSS rule gating their display by `.active` at all (unlike
    // `#review-panel`/`#insights-panel`, which have `#id.active { display:
    // flex }`). index.html's own deactivation code (`_showWarmSessionShell` and the panel-switch block) hides these
    // four via an EXPLICIT `style.display = 'none'` alongside the class
    // removal; without it a div's default `display: block` keeps it laid out
    // and clickable. Root-caused via real-browser evidence: `#setup-panel`
    // measured `class=""` (no `.active`) yet its `.integration` child still
    // intercepted `card.hover()` — the class was already gone, the element
    // was never actually hidden.
    await page.evaluate(() => {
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
  });

  test('assistant cards copy their original markdown without collapsing the turn', async ({ page }) => {
    const markdown = '# Result\n\n- **Markdown stays intact**\n- `exact code`';
    await page.evaluate((source) => {
      window.__copiedConversationMessage = null;
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async (value) => { window.__copiedConversationMessage = value; } },
      });

      // Addendum A(b): `#welcome` (the session-overview screen) has `flex: 1`
      // and is visible by default on a fresh page with no session activated —
      // exactly this test's setup, since it never selects a real session tab.
      // `host` is ALSO `.term-container { flex: 1 }`, so the two compete
      // 50/50 for #terminal-area's height instead of host getting the full
      // space a real session activation would give it (which hides #welcome).
      // At half height the assistant card sits under #session-attachment-tray/
      // #setup-panel's real fixed chrome, so `card.hover()` — the one
      // genuine Playwright pointer action in this file, everything else uses
      // page.evaluate DOM queries that don't care about visual stacking —
      // hits those instead. Not a conversation-view regression: hide #welcome
      // the same way a real session activation would.
      const welcome = document.getElementById('welcome');
      if (welcome) welcome.style.display = 'none';
      const sid = 'conversation-copy-markdown';
      const host = document.createElement('div');
      host.id = 'conversation-copy-host';
      host.className = 'term-container active';
      host.dataset.sessionId = sid;
      host.style.cssText = 'width:1100px;height:420px;position:relative;';
      const convView = createConversationView(sid);
      convView.style.display = 'flex';
      convView.style.height = '420px';
      host.appendChild(convView);
      document.getElementById('terminal-area').appendChild(host);
      populateConversationView(convView, [
        { type: 'user', data: { text: 'Return Markdown.', parentUuid: 'copy-user' }, timestamp: '2026-07-13T12:00:00Z' },
        { type: 'assistant', data: { text: source, parentUuid: 'copy-assistant' }, timestamp: '2026-07-13T12:00:01Z' },
      ]);
      const turn = convView.querySelector('.prompt-turn');
      MR.setPromptTurnExpanded(turn, true);
    }, markdown);

    const card = page.locator('#conversation-copy-host .review-msg.assistant');
    const copy = card.locator('.msg-copy-btn');
    await card.hover();
    await expect(copy).toBeVisible();
    await expect(copy).toHaveAttribute('aria-label', 'Copy message as Markdown');
    await copy.click();

    await expect(copy).toHaveText('Copied');
    expect(await page.evaluate(() => window.__copiedConversationMessage)).toBe(markdown);
    await expect(page.locator('#conversation-copy-host .prompt-turn')).toHaveClass(/expanded/);
  });

  test('prompt cards keep their content height instead of shrinking into empty bars', async ({ page }) => {
    const metrics = await page.evaluate(() => {
      const sid = 'conversation-layout-flex-shrink';
      const host = document.createElement('div');
      host.className = 'term-container active';
      host.dataset.sessionId = sid;
      host.style.cssText = 'width:1100px;height:360px;position:relative;';

      const convView = createConversationView(sid);
      convView.style.display = 'flex';
      convView.style.height = '360px';
      convView.style.width = '100%';
      host.appendChild(convView);
      document.getElementById('terminal-area').appendChild(host);

      const events = [];
      for (let i = 0; i < 14; i += 1) {
        events.push({
          type: 'user',
          data: {
            text: `Prompt ${i}: inspect the conversation layout and keep this visible.`,
            parentUuid: `layout-user-${i}`,
          },
          timestamp: `2026-05-02T12:${String(i).padStart(2, '0')}:00Z`,
        });
        events.push({
          type: 'assistant',
          data: {
            text: `Reply ${i}: a normal answer that belongs under the prompt turn.`,
            parentUuid: `layout-assistant-${i}`,
          },
          timestamp: `2026-05-02T12:${String(i).padStart(2, '0')}:01Z`,
        });
      }
      populateConversationView(convView, events);

      const turns = Array.from(convView.querySelectorAll('.prompt-turn'));
      const turnMetrics = turns.map((turn) => {
        const tr = turn.getBoundingClientRect();
        const header = turn.querySelector('.prompt-turn-header');
        const hr = header.getBoundingClientRect();
        const msgText = turn.querySelector('.prompt-turn-prompt .msg-text');
        const mr = msgText.getBoundingClientRect();
        return {
          turnHeight: tr.height,
          headerHeight: hr.height,
          textBottomWithinTurn: mr.bottom <= tr.bottom + 0.5,
          text: msgText.textContent.trim(),
        };
      });

      const clipped = turnMetrics.filter(m => m.turnHeight + 0.5 < m.headerHeight || !m.textBottomWithinTurn);
      const scrollHeight = convView.scrollHeight;
      const clientHeight = convView.clientHeight;
      host.remove();
      return {
        scrollHeight,
        clientHeight,
        turnCount: turns.length,
        clippedCount: clipped.length,
        sample: turnMetrics.slice(0, 3),
      };
    });

    expect(metrics.turnCount).toBe(14);
    expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight + 200);
    expect(metrics.clippedCount).toBe(0);
    for (const sample of metrics.sample) {
      expect(sample.turnHeight).toBeGreaterThanOrEqual(sample.headerHeight - 0.5);
      expect(sample.text).toContain('Prompt');
    }
  });

  test('setup details have expandable headers and readable bodies', async ({ page }) => {
    const metrics = await page.evaluate(() => {
      const sid = 'conversation-layout-setup-details';
      const host = document.createElement('div');
      host.className = 'term-container active';
      host.dataset.sessionId = sid;
      host.style.cssText = 'width:1100px;height:460px;position:relative;';

      const convView = createConversationView(sid);
      convView.style.display = 'flex';
      convView.style.height = '460px';
      convView.style.width = '100%';
      host.appendChild(convView);
      document.getElementById('terminal-area').appendChild(host);

      // Kind-typed rows (the ingest types them; the pre-v4 tag sniffing is retired): three
      // pre-prompt context notes form the setup group, the human prompt opens the first turn.
      populateConversationView(convView, [
        {
          type: 'summary',
          data: { kind: 'context_note', provenance: 'harness_context', role: 'system', turnId: 'setup', text: 'System prompt: load AGENTS.md and show details on demand.', parentUuid: 'setup-summary-1' },
          timestamp: '2026-05-26T08:00:00Z',
        },
        {
          type: 'system',
          data: { kind: 'context_note', provenance: 'harness_context', role: 'system', turnId: 'setup', text: 'Runtime context: cwd is /workspace/project.', parentUuid: 'setup-system-2' },
          timestamp: '2026-05-26T08:00:01Z',
        },
        {
          type: 'user',
          data: { kind: 'context_note', provenance: 'harness_context', role: 'user', turnId: 'setup', text: 'Use the local renderer contract before editing.', parentUuid: 'setup-user-3' },
          timestamp: '2026-05-26T08:00:02Z',
        },
        {
          type: 'user',
          data: { kind: 'user_prompt', provenance: 'human', role: 'user', turnId: 'turn-real', text: 'Actual prompt: fix the setup detail rows.', parentUuid: 'prompt-real' },
          timestamp: '2026-05-26T08:01:00Z',
        },
        {
          type: 'assistant',
          data: { kind: 'assistant_final', role: 'assistant', turnId: 'turn-real', text: 'I found the renderer mismatch and fixed it.', parentUuid: 'assistant-real' },
          timestamp: '2026-05-26T08:01:01Z',
        },
      ]);

      const turns = Array.from(convView.querySelectorAll('.prompt-turn'));
      // Same `:scope >` restructuring bug as the other rewrites
      // in this file — `.setup-turn` lives under `.conversation-turn-list`,
      // a grandchild of `.conversation-view`, not a direct child.
      const setup = convView.querySelector('.setup-turn');
      const rows = Array.from(setup?.querySelectorAll('.review-msg.context-note') || []);
      const first = rows[0];
      const firstHeader = first?.querySelector('.msg-header');
      const firstBody = first?.querySelector('.msg-text');
      const before = first?.classList.contains('expanded') || false;
      first?.click(); // a context note toggles on the whole row
      const after = first?.classList.contains('expanded') || false;
      const realPromptText = convView.querySelector('.prompt-turn:not(.setup-turn) .prompt-turn-prompt .msg-text')?.textContent || '';
      const result = {
        turnCount: turns.length,
        setupRowCount: rows.length,
        setupText: setup?.textContent || '',
        firstHeaderText: firstHeader?.textContent || '',
        firstBodyText: firstBody?.textContent || '',
        before,
        after,
        ariaExpanded: firstHeader?.getAttribute('aria-expanded') || '',
        realPromptText,
      };
      host.remove();
      return result;
    });

    expect(metrics.turnCount).toBe(2);
    expect(metrics.setupRowCount).toBe(3);
    expect(metrics.setupText).toContain('Runtime context');
    expect(metrics.setupText).toContain('Use the local renderer contract');
    expect(metrics.firstHeaderText).toContain('Notice');
    expect(metrics.firstBodyText).toContain('load AGENTS.md');
    expect(metrics.before).toBe(false);
    expect(metrics.after).toBe(true);
    expect(metrics.realPromptText).toContain('Actual prompt');
  });

  test('empty system call rows collapse into one compact conversation group', async ({ page }) => {
    const metrics = await page.evaluate(() => {
      const sid = 'conversation-layout-system-collapse';
      const host = document.createElement('div');
      host.className = 'term-container active';
      host.dataset.sessionId = sid;
      host.style.cssText = 'width:1100px;height:460px;position:relative;';

      const convView = createConversationView(sid);
      convView.style.display = 'flex';
      convView.style.height = '460px';
      convView.style.width = '100%';
      host.appendChild(convView);
      document.getElementById('terminal-area').appendChild(host);

      populateConversationView(convView, [
        { type: 'summary', data: { text: '', parentUuid: 'claude-empty-1' }, timestamp: '2026-05-30T12:00:00Z' },
        { type: 'system', data: { text: '', parentUuid: 'claude-empty-2' }, timestamp: '2026-05-30T12:00:01Z' },
        { type: 'summary', data: { text: '', parentUuid: 'claude-empty-3' }, timestamp: '2026-05-30T12:00:02Z' },
        { type: 'user', data: { text: 'Actual prompt after system activity.', parentUuid: 'prompt-real' }, timestamp: '2026-05-30T12:01:00Z' },
        { type: 'system', data: { text: '', parentUuid: 'codex-empty-1' }, timestamp: '2026-05-30T12:01:01Z' },
        { type: 'summary', data: { text: '', parentUuid: 'codex-empty-2' }, timestamp: '2026-05-30T12:01:02Z' },
        { type: 'assistant', data: { text: 'Provider response stays visible.', parentUuid: 'assistant-real' }, timestamp: '2026-05-30T12:01:03Z' },
      ]);

      // Same `:scope >` restructuring bug as the other rewrites
      // in this file (see the comment near the duplicate-prompt test below) —
      // `.setup-turn` lives under `.conversation-turn-list`, a grandchild of
      // `.conversation-view`, not a direct child.
      const setupGroup = convView.querySelector('.setup-turn .conv-system-group');
      const promptGroup = convView.querySelector('.prompt-turn:not(.setup-turn) .conv-system-group');
      const setupItems = setupGroup ? setupGroup.querySelectorAll('.system-activity-item').length : 0;
      const promptItems = promptGroup ? promptGroup.querySelectorAll('.system-activity-item').length : 0;
      const blankSummaryRows = convView.querySelectorAll('.review-msg.summary .msg-empty').length;
      const setupHeight = setupGroup ? setupGroup.getBoundingClientRect().height : 0;
      const promptText = convView.querySelector('.prompt-turn:not(.setup-turn) .prompt-turn-prompt .msg-text')?.textContent || '';
      const responseText = convView.querySelector('.prompt-turn:not(.setup-turn) .review-msg.assistant .msg-text')?.textContent || '';
      const result = {
        setupGroupText: setupGroup?.textContent || '',
        promptGroupText: promptGroup?.textContent || '',
        setupItems,
        promptItems,
        blankSummaryRows,
        setupHeight,
        promptText,
        responseText,
      };
      host.remove();
      return result;
    });

    expect(metrics.setupItems).toBe(3);
    expect(metrics.promptItems).toBe(2);
    expect(metrics.blankSummaryRows).toBe(0);
    expect(metrics.setupGroupText).toContain('3 events');
    expect(metrics.promptGroupText).toContain('2 events');
    expect(metrics.setupGroupText).toContain('No details recorded');
    expect(metrics.setupHeight).toBeLessThan(70);
    expect(metrics.promptText).toContain('Actual prompt');
    expect(metrics.responseText).toContain('Provider response stays visible');
  });

  test('markdown cleanup removes heading-adjacent separator rails but keeps real thematic breaks', async ({ page }) => {
    const metrics = await page.evaluate(() => {
      const host = document.createElement('div');
      host.className = 'review-msg assistant';
      host.innerHTML = '<div class="msg-text">'
        + window.MR.formatMsgText([
          'Audit complete.',
          '',
          '---',
          '',
          '# Portfolio UX Audit',
          '',
          'The heading owns this section break.',
          '',
          '---',
          '',
          '## Critical Issues',
          '',
          'Before',
          '',
          '---',
          '',
          'After',
        ].join('\n'))
        + '</div>';
      document.getElementById('terminal-area').appendChild(host);

      function tagName(node) {
        while (node) {
          if (node.nodeType === 3 && !node.textContent.trim()) {
            node = node.previousSibling;
            continue;
          }
          return node.nodeType === 1 ? node.tagName.toLowerCase() : '#text';
        }
        return '';
      }

      const hrs = Array.from(host.querySelectorAll('.msg-text hr')).map((hr) => ({
        prev: tagName(hr.previousSibling),
        next: (() => {
          let node = hr.nextSibling;
          while (node) {
            if (node.nodeType === 3 && !node.textContent.trim()) {
              node = node.nextSibling;
              continue;
            }
            return node.nodeType === 1 ? node.tagName.toLowerCase() : '#text';
          }
          return '';
        })(),
      }));
      const headingText = Array.from(host.querySelectorAll('h1, h2')).map((el) => el.textContent.trim());
      const bodyText = host.textContent;
      host.remove();
      return { hrCount: hrs.length, hrs, headingText, bodyText };
    });

    expect(metrics.headingText).toEqual(['Portfolio UX Audit', 'Critical Issues']);
    expect(metrics.hrCount).toBe(1);
    expect(metrics.hrs[0]).toEqual({ prev: 'p', next: 'p' });
    expect(metrics.bodyText).toContain('Before');
    expect(metrics.bodyText).toContain('After');
  });

  test('Codex operational warnings collapse into one low-noise warning group', async ({ page }) => {
    const metrics = await page.evaluate(() => {
      const warnings = [
        '⚠ Under-development features enabled: codex_git_commit. Under-development features are incomplete and may behave unpredictably.',
        '⚠ MCP client for `memda` failed to start: MCP startup failed: handshaking with MCP server failed.',
        '⚠ MCP client for `memda` failed to start: MCP startup failed: handshaking with MCP server failed.',
        '⚠ Skipped loading 1 skill(s) due to invalid SKILL.md files.',
        '⚠ /Users/example-test/.codex/plugins/cache/example-org/example-skill/SKILL.md: invalid description: exceeds maximum length of 1024 characters',
        'The slack MCP server is not logged in. Run `codex mcp login slack`.',
      ];

      const reviewHost = document.getElementById('review-messages');
      const originalReviewHtml = reviewHost.innerHTML;
      const reviewHtml = MR.buildTurns([
        { role: 'user', text: 'continue', timestamp: '2026-05-17T10:00:00Z' },
        { role: 'assistant', text: warnings[0], agentLabel: 'Codex', timestamp: '2026-05-17T10:00:01Z' },
        { role: 'assistant', text: 'Intermediate Codex narration should stay outside the warning group.', agentLabel: 'Codex', timestamp: '2026-05-17T10:00:02Z' },
        ...warnings.slice(1).map((text, i) => ({ role: 'assistant', text, agentLabel: 'Codex', timestamp: `2026-05-17T10:00:0${i + 3}Z` })),
        { role: 'assistant', text: 'Actual result after the warnings remains visible.', agentLabel: 'Codex', timestamp: '2026-05-17T10:00:09Z' },
      ], { sessionId: 'render-spec-session' }).map(MR.renderReviewTurn).join('');
      reviewHost.innerHTML = DOMPurify.sanitize(reviewHtml, {
        ADD_ATTR: ['style', 'data-idx', 'data-role', 'data-turn-id', 'data-msg-idx', 'data-parent-uuid', 'role', 'tabindex', 'aria-expanded'],
      });
      const reviewGroup = reviewHost.querySelector('.codex-warning-group');
      const reviewGroupText = reviewGroup?.textContent || '';
      const reviewItemCount = reviewGroup?.querySelectorAll('.codex-warning-item').length || 0;
      const reviewRepeatText = reviewGroup?.querySelector('.codex-warning-repeat')?.textContent || '';
      const reviewCollapsedBefore = !!reviewGroup && !reviewGroup.classList.contains('expanded');
      reviewGroup?.querySelector('.thought-group-header')?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      const reviewExpandedAfter = !!reviewGroup && reviewGroup.classList.contains('expanded');
      const reviewActualResultVisible = (reviewHost.textContent || '').includes('Actual result after the warnings remains visible.');

      const sid = 'conversation-layout-codex-warning-group';
      const host = document.createElement('div');
      host.className = 'term-container active';
      host.dataset.sessionId = sid;
      host.style.cssText = 'width:1300px;height:620px;position:relative;';
      const convView = createConversationView(sid);
      convView.style.display = 'flex';
      convView.style.height = '620px';
      convView.style.width = '100%';
      host.appendChild(convView);
      document.getElementById('terminal-area').appendChild(host);

      populateConversationView(convView, [
        { type: 'user', data: { text: 'continue', parentUuid: 'codex-warn-user' }, timestamp: '2026-05-17T10:01:00Z' },
        {
          type: 'assistant',
          data: { text: warnings[0], parentUuid: 'codex-warn-0' },
          timestamp: '2026-05-17T10:01:01Z',
        },
        {
          type: 'assistant',
          data: { text: 'Intermediate live Codex narration should stay outside the warning group.', parentUuid: 'codex-warn-middle' },
          timestamp: '2026-05-17T10:01:02Z',
        },
        ...warnings.slice(1).map((text, i) => ({
          type: 'assistant',
          data: { text, parentUuid: `codex-warn-${i + 1}` },
          timestamp: `2026-05-17T10:01:0${i + 3}Z`,
        })),
        {
          type: 'assistant',
          data: { text: 'Actual live conversation result remains visible.', parentUuid: 'codex-warn-final' },
          timestamp: '2026-05-17T10:01:09Z',
        },
      ]);

      const convTurn = convView.querySelector('.prompt-turn');
      const convGroups = convTurn ? Array.from(convTurn.querySelectorAll('.prompt-turn-response > .codex-warning-group')) : [];
      const convGroup = convGroups[0];
      const convText = convTurn?.textContent || '';
      const convResult = {
        reviewGroupCount: reviewHost.querySelectorAll('.codex-warning-group').length,
        reviewItemCount,
        reviewRepeatText,
        reviewCollapsedBefore,
        reviewExpandedAfter,
        reviewGroupText,
        reviewActualResultVisible,
        convGroupCount: convGroups.length,
        convItemCount: convTurn?.querySelectorAll('.prompt-turn-response .codex-warning-item').length || 0,
        convGroupText: convGroup?.textContent || '',
        convIntermediateVisible: convText.includes('Intermediate live Codex narration'),
        convFinalVisible: convText.includes('Actual live conversation result remains visible.'),
      };
      host.remove();
      reviewHost.innerHTML = originalReviewHtml;
      return convResult;
    });

    expect(metrics.reviewGroupCount).toBe(1);
    expect(metrics.reviewItemCount).toBe(5);
    expect(metrics.reviewRepeatText).toBe('×2');
    expect(metrics.reviewCollapsedBefore).toBe(true);
    expect(metrics.reviewExpandedAfter).toBe(true);
    expect(metrics.reviewGroupText).toContain('Codex warnings');
    expect(metrics.reviewGroupText).toContain('MCP startup');
    expect(metrics.reviewGroupText).toContain('invalid skills');
    expect(metrics.reviewActualResultVisible).toBe(true);
    // The contract-v4 builder groups ADJACENT warnings only (the retired live-event path merged
    // across interleaved narration); every warning still renders inside a collapsed warning group.
    expect(metrics.convGroupCount).toBeGreaterThanOrEqual(1);
    expect(metrics.convItemCount).toBe(6);
    expect(metrics.convGroupText).toContain('Codex warnings');
    expect(metrics.convIntermediateVisible).toBe(true);
    expect(metrics.convFinalVisible).toBe(true);
  });

  test('Memda separator-only markdown rails do not render as conversation output', async ({ page }) => {
    const metrics = await page.evaluate(() => {
      const sid = 'conversation-layout-memda-separator-rails';
      const host = document.createElement('div');
      host.className = 'term-container active';
      host.dataset.sessionId = sid;
      host.style.cssText = 'width:1300px;height:620px;position:relative;';

      const convView = createConversationView(sid);
      convView.style.display = 'flex';
      convView.style.height = '620px';
      convView.style.width = '100%';
      host.appendChild(convView);
      document.getElementById('terminal-area').appendChild(host);

      const prompt = {
        type: 'user',
        data: { text: 'Ask Memda to improve the coding-agent UX.', parentUuid: 'memda-rails-user' },
        timestamp: '2026-05-16T18:00:00Z',
      };
      const separatorOnly = {
        type: 'assistant',
        data: { text: '---\n---\n---\n---', model: 'memda', parentUuid: 'memda-rails-separators' },
        timestamp: '2026-05-16T18:00:01Z',
      };
      const meaningfulSeparator = {
        type: 'assistant',
        data: { text: 'Before\n\n---\n---\n---\n\nAfter', model: 'memda', parentUuid: 'memda-rails-real' },
        timestamp: '2026-05-16T18:00:02Z',
      };
      const thinking = {
        type: 'assistant',
        data: { text: 'Memda is thinking ...', model: 'memda', parentUuid: 'memda-rails-thinking' },
        timestamp: '2026-05-16T18:00:03Z',
      };

      populateConversationView(convView, [prompt, separatorOnly, meaningfulSeparator, thinking]);

      const turn = convView.querySelector('.prompt-turn');
      const body = turn.querySelector('.prompt-turn-response');
      const responseRows = Array.from(body.children || [])
        .filter(el => !(el.classList && el.classList.contains('prompt-turn-empty')));
      const emptyRows = responseRows.filter(row => !String(row.textContent || '').trim());
      const html = body.innerHTML;
      const result = {
        responseCount: responseRows.length,
        emptyRowCount: emptyRows.length,
        totalHr: body.querySelectorAll('hr').length,
        text: body.textContent,
        leakedRails: /<hr\b[\s\S]*<hr\b/.test(html),
      };

      const reviewHost = document.createElement('div');
      reviewHost.innerHTML = MR.buildTurns([
        { role: 'user', text: prompt.data.text, timestamp: prompt.timestamp },
        { role: 'assistant', text: separatorOnly.data.text, timestamp: separatorOnly.timestamp },
        { role: 'assistant', text: meaningfulSeparator.data.text, timestamp: meaningfulSeparator.timestamp },
      ], { sessionId: 'render-spec-session' }).map(MR.renderReviewTurn).join('');
      result.reviewHr = reviewHost.querySelectorAll('hr').length;
      result.reviewText = reviewHost.textContent;
      result.reviewEmptyAssistantRows = Array.from(reviewHost.querySelectorAll('.review-msg.assistant'))
        .filter(row => !String(row.textContent || '').trim()).length;

      host.remove();
      return result;
    });

    expect(metrics.responseCount).toBe(2);
    expect(metrics.emptyRowCount).toBe(0);
    expect(metrics.totalHr).toBe(1);
    expect(metrics.leakedRails).toBe(false);
    expect(metrics.text).toContain('Before');
    expect(metrics.text).toContain('After');
    expect(metrics.text).toContain('Memda is thinking');
    expect(metrics.reviewHr).toBe(1);
    expect(metrics.reviewText).toContain('Before');
    expect(metrics.reviewText).toContain('After');
    expect(metrics.reviewEmptyAssistantRows).toBe(0);
  });

  test('prompt image metadata renders as attachments in conversation and review', async ({ page }) => {
    const metrics = await page.evaluate(() => {
      const imagePath = '/Users/example-test/images/ctm-reference-paste.png';
      const promptText = `$demo-skill inspect this [Image #1]\n[Attached image: "${imagePath}"]`;
      const sid = 'conversation-layout-image-attachments';
      const host = document.createElement('div');
      host.className = 'term-container active';
      host.dataset.sessionId = sid;
      host.style.cssText = 'width:1200px;height:520px;position:relative;';

      const convView = createConversationView(sid);
      convView.style.display = 'flex';
      convView.style.height = '520px';
      convView.style.width = '100%';
      host.appendChild(convView);
      document.getElementById('terminal-area').appendChild(host);

      populateConversationView(convView, [
        {
          type: 'user',
          data: { text: promptText, parentUuid: 'image-user' },
          timestamp: '2026-05-20T10:07:57Z',
        },
        {
          type: 'assistant',
          data: { text: 'I can inspect the attached image.', parentUuid: 'image-assistant' },
          timestamp: '2026-05-20T10:07:58Z',
        },
      ]);

      const convTurn = convView.querySelector('.prompt-turn');
      const convPrompt = convTurn?.querySelector('.prompt-turn-prompt');
      const convAttachment = convPrompt?.querySelector('.msg-image-attachment');
      const convImg = convAttachment?.querySelector('img');

      const reviewHost = document.createElement('div');
      reviewHost.innerHTML = MR.buildTurns([
        { role: 'user', text: promptText, timestamp: '2026-05-20T10:07:57Z', parentUuid: 'review-image-user' },
        { role: 'assistant', text: 'I can inspect the attached image.', timestamp: '2026-05-20T10:07:58Z' },
      ], { sessionId: 'render-spec-session' }).map(MR.renderReviewTurn).join('');
      document.body.appendChild(reviewHost);
      const reviewPrompt = reviewHost.querySelector('.prompt-turn-prompt');
      const reviewAttachment = reviewPrompt?.querySelector('.msg-image-attachment');
      const reviewImg = reviewAttachment?.querySelector('img');

      const structuredHost = document.createElement('div');
      structuredHost.innerHTML = MR.renderReviewMsg({
        role: 'user',
        text: '',
        attachments: [{ type: 'image', path: '/Users/example-test/images/structured-shot.png', label: '[Image #2]' }],
        timestamp: '2026-05-20T10:08:00Z',
      }, 0);
      document.body.appendChild(structuredHost);
      const structuredAttachment = structuredHost.querySelector('.msg-image-attachment');
      const structuredImg = structuredAttachment?.querySelector('img');
      const imageMetrics = (img) => {
        if (!img) return { objectFit: '', height: 0 };
        const rect = img.getBoundingClientRect();
        return {
          objectFit: getComputedStyle(img).objectFit,
          height: rect.height,
        };
      };

      const result = {
        convSrc: convImg?.getAttribute('src') || '',
        convHref: convAttachment?.getAttribute('href') || '',
        convText: convPrompt?.textContent || '',
        convImage: imageMetrics(convImg),
        reviewSrc: reviewImg?.getAttribute('src') || '',
        reviewHref: reviewAttachment?.getAttribute('href') || '',
        reviewText: reviewPrompt?.textContent || '',
        reviewImage: imageMetrics(reviewImg),
        structuredSrc: structuredImg?.getAttribute('src') || '',
        structuredText: structuredHost.textContent || '',
        structuredImage: imageMetrics(structuredImg),
        convAttachmentCount: convPrompt?.querySelectorAll('.msg-image-attachment').length || 0,
        reviewAttachmentCount: reviewPrompt?.querySelectorAll('.msg-image-attachment').length || 0,
      };
      host.remove();
      reviewHost.remove();
      structuredHost.remove();
      return result;
    });

    expect(metrics.convAttachmentCount).toBe(1);
    expect(metrics.reviewAttachmentCount).toBe(1);
    expect(metrics.convSrc).toBe('/api/images/file/ctm-reference-paste.png');
    expect(metrics.convHref).toBe('/api/images/file/ctm-reference-paste.png');
    expect(metrics.reviewSrc).toBe('/api/images/file/ctm-reference-paste.png');
    expect(metrics.reviewHref).toBe('/api/images/file/ctm-reference-paste.png');
    expect(metrics.convText).toContain('[Image #1]');
    expect(metrics.reviewText).toContain('[Image #1]');
    expect(metrics.convText).not.toContain('Attached image');
    expect(metrics.reviewText).not.toContain('Attached image');
    expect(metrics.convText).not.toContain('/Users/example-test');
    expect(metrics.reviewText).not.toContain('/Users/example-test');
    expect(metrics.structuredSrc).toBe('/api/images/file/structured-shot.png');
    expect(metrics.structuredText).toContain('(image attachment)');
    expect(metrics.structuredText).toContain('[Image #2]');
    // The Conv prompt thumbnail is 96 px tall, cropped to fill (cover).
    // Review and structured renders keep app.css's own rule (contain, 156 px).
    expect(metrics.convImage.objectFit).toBe('cover');
    expect(metrics.reviewImage.objectFit).toBe('contain');
    expect(metrics.structuredImage.objectFit).toBe('contain');
    expect(metrics.convImage.height).toBeGreaterThanOrEqual(95);
    expect(metrics.convImage.height).toBeLessThanOrEqual(97);
    expect(metrics.reviewImage.height).toBeGreaterThanOrEqual(140);
    expect(metrics.structuredImage.height).toBeGreaterThanOrEqual(140);
  });

  test('live duplicate prompt merges into primed conversation without hiding later logs', async ({ page }) => {
    const metrics = await page.evaluate(async () => {
      const sid = 'conversation-layout-live-duplicate-prompt';
      const host = document.createElement('div');
      host.className = 'term-container active';
      host.dataset.sessionId = sid;
      host.style.cssText = 'width:960px;height:560px;position:relative;';

      const convView = createConversationView(sid);
      convView.style.display = 'flex';
      convView.style.height = '560px';
      convView.style.width = '100%';
      host.appendChild(convView);
      document.getElementById('terminal-area').appendChild(host);

      const duplicatePrompt = '$demo-skill in the conversation page, keep the image inside the log width: [Image #1]';
      // Prime through the real v4 fetch path: one cached turn (prompt + one answer).
      const realFetch = window.fetch.bind(window);
      window.fetch = async (url, opts) => {
        if (String(url || '').includes('/api/session/messages') && String(url).includes('conversationContract=4')) {
          return window.__v4.response(window.__v4.page([
            { role: 'user', text: duplicatePrompt, id: 'cached-user-prompt', timestamp: '2026-05-23T08:54:33Z' },
            { role: 'assistant', text: 'Cached agent detail remains visible.', id: 'cached-assistant-detail', timestamp: '2026-05-23T08:54:34Z' },
          ], { status: 'ready' }));
        }
        return realFetch(url, opts);
      };
      await _primeConversationView(sid, convView, { force: true });
      window.fetch = realFetch;
      const cachedTurnId = 'turn-cached-user-prompt';

      // Live rows fold by turnId: a re-delivered prompt and a re-delivered answer (new ids, same text)
      // must not duplicate, a genuinely new answer appends to the SAME turn, and a repeat of the
      // prompt text under a NEW turnId is a legitimate second turn.
      _applyStreamEvent(sid, convView, {
        type: 'stream-event', id: 'live-user-prompt', turnId: cachedTurnId, kind: 'user_prompt', provenance: 'human',
        eventType: 'user', data: { type: 'user', text: duplicatePrompt, parentUuid: 'live-user-prompt' },
        timestamp: '2026-05-23T08:54:33Z',
      });
      _applyStreamEvent(sid, convView, {
        type: 'stream-event', id: 'live-duplicate-assistant-detail', turnId: cachedTurnId, kind: 'assistant_final',
        eventType: 'assistant', data: { type: 'assistant', text: 'Cached agent detail remains visible.', parentUuid: 'live-duplicate-assistant-detail' },
        timestamp: '2026-05-23T08:54:34Z',
      });
      _applyStreamEvent(sid, convView, {
        type: 'stream-event', id: 'live-assistant-detail', turnId: cachedTurnId, kind: 'assistant_final',
        eventType: 'assistant', data: { type: 'assistant', text: 'Live agent log still appends after duplicate prompt.', parentUuid: 'live-assistant-detail' },
        timestamp: '2026-05-23T08:54:35Z',
      });
      _applyStreamEvent(sid, convView, {
        type: 'stream-event', id: 'legitimate-repeat-user', turnId: 'turn-legitimate-repeat', kind: 'user_prompt', provenance: 'human',
        eventType: 'user', data: { type: 'user', text: duplicatePrompt, parentUuid: 'legitimate-repeat-user' },
        timestamp: '2026-05-23T08:54:43Z',
      });
      await _getRenderCoordinator(sid, convView).flush();
      // The live projection is settled once the repeat prompt has its own card and the new answer
      // sits in the cached turn. That is a DOM condition: wait on the mutation that produces it
      // (an event, no clock), never on a 10 s deadline polled every 20 ms. Bounded only by the
      // calling test's own guard.
      await new Promise((resolve) => {
        const settled = () => {
          const nodes = convView.querySelectorAll('.prompt-turn');
          return nodes.length === 2 && (nodes[0].textContent || '').includes('Live agent log still appends');
        };
        if (settled()) return resolve();
        const observer = new MutationObserver(() => {
          if (!settled()) return;
          observer.disconnect();
          resolve();
        });
        observer.observe(convView, { childList: true, subtree: true, characterData: true });
      });

      // `createConversationView` builds the
      // scroller structure (chrome/scrollViewport/turnList) up front,
      // so turns land under `.conversation-turn-list` — a GRANDCHILD of
      // `.conversation-view`, not a direct child. `:scope > .prompt-turn`
      // predates that restructuring and always returns zero here; `.prompt-turn`
      // (no scope) finds them at whatever depth they actually live, which is
      // what every other render path (`_findDuplicateConversationPromptTurn`,
      // the render coordinator's own indexing) already assumes. Every OTHER
      // `:scope > .prompt-turn` in this file was rewritten the same way (real-
      // browser evidence: :342/:65/:138/:219 all returned a null/zero turn
      // once this restructuring landed, not just this test).
      const turns = Array.from(convView.querySelectorAll('.prompt-turn'));
      const firstTurn = turns[0];
      const firstResponseText = firstTurn ? (firstTurn.querySelector('.prompt-turn-response')?.textContent || '') : '';
      const result = {
        turnCount: turns.length,
        promptTexts: turns.map(turn => (turn.querySelector('.prompt-turn-prompt .msg-text')?.textContent || '').trim()),
        firstResponseText,
        cachedDetailOccurrences: (firstResponseText.match(/Cached agent detail remains visible\./g) || []).length,
        liveDetailOccurrences: (firstResponseText.match(/Live agent log still appends after duplicate prompt\./g) || []).length,
        latestPromptText: turns[turns.length - 1] ? (turns[turns.length - 1].querySelector('.prompt-turn-prompt .msg-text')?.textContent || '') : '',
      };
      host.remove();
      return result;
    });

    expect(metrics.turnCount).toBe(2);
    expect(metrics.promptTexts.filter(text => text.includes('fix the image into the size')).length).toBe(2);
    expect(metrics.firstResponseText).toContain('Cached agent detail remains visible.');
    expect(metrics.firstResponseText).toContain('Live agent log still appends after duplicate prompt.');
    expect(metrics.cachedDetailOccurrences).toBe(1);
    expect(metrics.liveDetailOccurrences).toBe(1);
    expect(metrics.latestPromptText).toContain('fix the image into the size');
  });

  test('desktop conversation markdown images fit inside the prompt log width', async ({ page }) => {
    const imageName = 'desktop-oversized-inline.svg';
    await page.route(`**/api/images/file/${imageName}`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'image/svg+xml',
        body: [
          '<svg xmlns="http://www.w3.org/2000/svg" width="1800" height="1400" viewBox="0 0 1800 1400">',
          '<rect width="1800" height="1400" fill="#f8fbff"/>',
          '<text x="900" y="720" text-anchor="middle" font-size="120" fill="#18213a">Oversized diagnostic image</text>',
          '</svg>',
        ].join(''),
      });
    });

    const metrics = await page.evaluate(async (name) => {
      const sid = 'conversation-layout-inline-image-fit';
      const host = document.createElement('div');
      host.className = 'term-container active';
      host.dataset.sessionId = sid;
      host.style.cssText = 'width:960px;height:560px;position:relative;';

      const convView = createConversationView(sid);
      convView.style.display = 'flex';
      convView.style.height = '560px';
      convView.style.width = '100%';
      host.appendChild(convView);
      document.getElementById('terminal-area').appendChild(host);

      populateConversationView(convView, [
        {
          type: 'user',
          data: {
            text: `Please inspect the full-width diagnostic.\n\n![large diagnostic](/api/images/file/${name})`,
            parentUuid: 'inline-image-fit-user',
          },
          timestamp: '2026-05-23T10:00:00Z',
        },
        {
          type: 'assistant',
          data: { text: 'I can inspect the constrained image.', parentUuid: 'inline-image-fit-assistant' },
          timestamp: '2026-05-23T10:00:01Z',
        },
      ]);

      const inlineImage = convView.querySelector('.prompt-turn-prompt .msg-text img');
      if (inlineImage && typeof inlineImage.decode === 'function') {
        await inlineImage.decode().catch(() => {});
      } else if (inlineImage && !inlineImage.complete) {
        await new Promise((resolve) => {
          inlineImage.addEventListener('load', resolve, { once: true });
          inlineImage.addEventListener('error', resolve, { once: true });
        });
      }

      const imageRect = inlineImage.getBoundingClientRect();
      const messageRect = inlineImage.closest('.msg-text').getBoundingClientRect();
      const turn = inlineImage.closest('.prompt-turn');
      const viewRect = convView.getBoundingClientRect();
      const result = {
        src: inlineImage.getAttribute('src') || '',
        imageWidth: imageRect.width,
        imageHeight: imageRect.height,
        imageRight: imageRect.right,
        messageWidth: messageRect.width,
        messageRight: messageRect.right,
        viewWidth: viewRect.width,
        viewScrollWidth: convView.scrollWidth,
        turnClientWidth: turn.clientWidth,
        turnScrollWidth: turn.scrollWidth,
        viewportHeight: window.innerHeight,
      };
      host.remove();
      return result;
    }, imageName);

    expect(metrics.src).toBe(`/api/images/file/${imageName}`);
    expect(metrics.imageWidth).toBeLessThanOrEqual(metrics.messageWidth + 1);
    expect(metrics.imageRight).toBeLessThanOrEqual(metrics.messageRight + 1);
    expect(metrics.imageHeight).toBeLessThanOrEqual(metrics.viewportHeight * 0.68 + 2);
    expect(metrics.viewScrollWidth).toBeLessThanOrEqual(metrics.viewWidth + 1);
    expect(metrics.turnScrollWidth).toBeLessThanOrEqual(metrics.turnClientWidth + 1);
  });

  test('prompt text can be selected without collapsing review or conversation turns', async ({ page }) => {
    const metrics = await page.evaluate(() => {
      function firstTextNode(root) {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
          acceptNode(node) {
            return String(node.textContent || '').trim()
              ? NodeFilter.FILTER_ACCEPT
              : NodeFilter.FILTER_REJECT;
          },
        });
        return walker.nextNode();
      }

      function selectText(root) {
        const textNode = firstTextNode(root);
        const range = document.createRange();
        range.setStart(textNode, 0);
        range.setEnd(textNode, Math.min(textNode.textContent.length, 28));
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        return sel.toString();
      }

      const originalReviewMessages = document.getElementById('review-messages');
      originalReviewMessages.id = 'review-messages-original';
      const reviewMessages = document.createElement('div');
      reviewMessages.id = 'review-messages';
      reviewMessages.style.cssText = 'position:absolute;left:20px;top:20px;width:900px;z-index:-1;';
      document.body.appendChild(reviewMessages);
      // The Review page mounts MR.createConversationTurn nodes (the same cards as the Conversation
      // tab), whose header wires the ONE toggle + selection guard.
      for (const turn of MR.buildTurns([
        {
          role: 'user',
          text: 'Copy this exact review prompt text from the prompt card.',
          timestamp: '2026-05-16T19:00:00Z',
        },
        {
          role: 'assistant',
          text: 'Acknowledged.',
          timestamp: '2026-05-16T19:00:01Z',
        },
      ], { sessionId: 'render-spec-session' })) reviewMessages.appendChild(MR.createConversationTurn(turn, {}));

      const reviewTurn = reviewMessages.querySelector('.prompt-turn');
      // `renderReviewTurn` never emits
      // `expanded` itself (production starts every Review turn collapsed —
      // `.prompt-turn-response` is `display:none` until a click toggles it,
      // same as Conversation, see message-renderer.js's renderReviewTurn and
      // app.css's `.prompt-turn.expanded .prompt-turn-response`). This test is
      // about the SELECTION GUARD — "selecting text must not collapse an
      // ALREADY-OPEN turn" — not about default expand state, so it must set
      // up that starting state explicitly, exactly like the Conversation half
      // below already does via `MR.setPromptTurnExpanded(conversationTurn,
      // true)`. Without this the assertion was unfalsifiable: a collapsed
      // turn stays collapsed whether or not the guard does anything.
      MR.setPromptTurnExpanded(reviewTurn, true);
      const reviewText = reviewTurn.querySelector('.prompt-turn-prompt .msg-text');
      const reviewUserSelect = getComputedStyle(reviewText).userSelect;
      const reviewSelection = selectText(reviewText);
      reviewText.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      const reviewStillExpanded = reviewTurn.classList.contains('expanded');
      window.getSelection().removeAllRanges();
      reviewText.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      const reviewClickStillToggles = !reviewTurn.classList.contains('expanded');
      reviewMessages.remove();
      originalReviewMessages.id = 'review-messages';

      // Addendum A: the shared `beforeEach` above already deactivates
      // `#welcome` and every `*-panel` sibling of `#terminal-area` — real-
      // browser evidence showed `#setup-panel.active` (not just `#welcome`)
      // starving the ad-hoc `.term-container.active` host below of any
      // measured height, which made `Selection.toString()` on a range fully
      // inside a valid `.msg-text` return "" (Chromium does not serialize
      // never-painted text even from a non-collapsed Range) — exactly why
      // `conversationSelection` came back empty here while the REVIEW half
      // (appended straight to `document.body`, always in view) worked.

      const sid = 'conversation-selectable-prompt-text';
      const host = document.createElement('div');
      host.className = 'term-container active';
      host.dataset.sessionId = sid;
      host.style.cssText = 'width:1100px;height:360px;position:relative;';
      const convView = createConversationView(sid);
      convView.style.display = 'flex';
      convView.style.height = '360px';
      convView.style.width = '100%';
      host.appendChild(convView);
      document.getElementById('terminal-area').appendChild(host);

      populateConversationView(convView, [
        {
          type: 'user',
          data: {
            text: 'Copy this exact conversation prompt text from the prompt card.',
            parentUuid: 'selectable-prompt-user',
          },
          timestamp: '2026-05-16T19:01:00Z',
        },
        {
          type: 'assistant',
          data: { text: 'Acknowledged.', parentUuid: 'selectable-prompt-assistant' },
          timestamp: '2026-05-16T19:01:01Z',
        },
      ]);

      const conversationTurn = convView.querySelector('.prompt-turn');
      MR.setPromptTurnExpanded(conversationTurn, true);
      const conversationText = conversationTurn.querySelector('.prompt-turn-prompt .msg-text');
      const conversationUserSelect = getComputedStyle(conversationText).userSelect;
      const conversationSelection = selectText(conversationText);
      conversationText.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      const conversationStillExpanded = conversationTurn.classList.contains('expanded');
      window.getSelection().removeAllRanges();
      conversationText.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      const conversationClickStillToggles = !conversationTurn.classList.contains('expanded');
      host.remove();

      return {
        reviewUserSelect,
        reviewSelection,
        reviewStillExpanded,
        reviewClickStillToggles,
        conversationUserSelect,
        conversationSelection,
        conversationStillExpanded,
        conversationClickStillToggles,
      };
    });

    expect(metrics.reviewUserSelect).toBe('text');
    expect(metrics.reviewSelection).toContain('Copy this exact review');
    expect(metrics.reviewStillExpanded).toBe(true);
    expect(metrics.reviewClickStillToggles).toBe(true);
    expect(metrics.conversationUserSelect).toBe('text');
    expect(metrics.conversationSelection).toContain('Copy this exact conversation');
    expect(metrics.conversationStillExpanded).toBe(true);
    expect(metrics.conversationClickStillToggles).toBe(true);
  });
});

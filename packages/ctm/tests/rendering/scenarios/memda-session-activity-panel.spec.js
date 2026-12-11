// @ts-check

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
const { createMemdaSession } = require('../helpers/memda-session-factory');

installRenderIsolation(test);

// The activity panel's own contract: a turn's step list grows instead of
// scrolling inside itself, the panel leads with the turn's retry history, and
// tool runs render as collapsed groups. Split out of
// memda-session-real-message.spec.js (size-frozen) and reusing its session
// factory.
test.describe('Memda session activity panel', () => {
  test('activity panel grows without an inner scroller, leads with retry history, and keeps tool calls as collapsed groups', async ({ page }) => {
    test.setTimeout(60000);

    await openCTM(page);
    await page.evaluate(() => {
      const wizard = document.getElementById('update-wizard');
      if (wizard) wizard.classList.add('hidden');
    });
    const created = await createMemdaSession(page);
    const sessionId = created.id;
    const root = page.locator(`#memda-session-${sessionId}`);

    await page.waitForFunction((id) => {
      return window._ctmState.sessions.has(id) && document.querySelector(`#memda-session-${id} .memda-input`);
    }, sessionId);

    // Two failed provider attempts feed the retry-history strip, then a long
    // reasoning/tool progression fills the step list.
    await page.evaluate((id) => {
      window.MemdaSession.handleProgress({
        id,
        event: {
          type: 'provider_attempt_error',
          data: { attempt: 1, message: 'deadline', providerError: { channel: 'provider_deadline', status: 504 } },
        },
      });
      window.MemdaSession.handleProgress({
        id,
        event: {
          type: 'provider_attempt_error',
          data: { attempt: 2, message: 'overloaded', providerError: { channel: 'provider_overloaded', status: 529 } },
        },
      });
      for (let step = 0; step < 12; step++) {
        window.MemdaSession.handleProgress({
          id,
          event: { type: 'reasoning_delta', data: { text: 'Reasoning step ' + step + ' about the plan.' } },
        });
        window.MemdaSession.handleProgress({
          id,
          event: {
            type: 'tool_call',
            id: 'call-' + step,
            tool: step % 2 === 0 ? 'read_file' : 'run_shell',
            args: { path: '/tmp/example-project/file-' + step + '.js' },
            summary: 'Inspect file ' + step,
          },
        });
        window.MemdaSession.handleProgress({
          id,
          event: {
            type: 'tool_result',
            id: 'call-' + step,
            tool: step % 2 === 0 ? 'read_file' : 'run_shell',
            output: 'tool output ' + step,
            duration_ms: 1200,
          },
        });
      }
      // A redacted reasoning_delta carries no text: requirement 3 says it must
      // not become a "Reasoning" card.
      window.MemdaSession.handleProgress({
        id,
        event: { type: 'reasoning_delta', data: { text: '', redacted: true } },
      });
    }, sessionId);

    const activity = root.locator('.memda-live-activity').first();
    await expect(activity).toHaveCount(1);
    await expect(activity.locator('.agent-step-card')).not.toHaveCount(0);

    // Requirement 1: no inner scroller — the step list has no height cap and
    // never scrolls inside itself.
    const listBox = await activity.locator('.memda-live-activity-list').evaluate((node) => {
      const style = getComputedStyle(node);
      return {
        overflowY: style.overflowY,
        maxHeight: style.maxHeight,
        scrollHeight: node.scrollHeight,
        clientHeight: node.clientHeight,
      };
    });
    expect(listBox.maxHeight).toBe('none');
    expect(['visible', 'clip']).toContain(listBox.overflowY);
    expect(listBox.scrollHeight).toBeLessThanOrEqual(listBox.clientHeight + 1);

    // Requirement 2: retry history sits immediately under the activity header,
    // not after the step text at the bottom of the panel.
    const retryPlacement = await activity.evaluate((node) => {
      const header = node.querySelector('.memda-live-activity-header');
      const retry = node.querySelector('.memda-provider-attempts');
      return {
        hasRetry: !!retry,
        isHeaderSibling: !!retry && header && header.nextElementSibling === retry,
        countText: retry ? (retry.querySelector('.memda-provider-attempts-count') || {}).textContent : '',
        labelText: retry ? (retry.querySelector('.memda-provider-attempts-label') || {}).textContent : '',
      };
    });
    expect(retryPlacement.hasRetry).toBe(true);
    expect(retryPlacement.isHeaderSibling).toBe(true);
    expect(retryPlacement.labelText).toBe('Retry history');
    expect(retryPlacement.countText).toBe('2 attempts · 2 error types');

    // Requirement 3: no step card is built from reasoning alone. This renderer
    // routes reasoning to the Thinking block and drops it from the
    // activity list, so the 12 reasoning deltas and the redacted (textless) one
    // add no cards and no "Memda is thinking" placeholder.
    await expect(activity).not.toContainText('Memda is thinking');
    await expect(activity.locator('.agent-step-card.agent-step-reasoning')).toHaveCount(0);

    // Requirement 4: the 12 consecutive tool calls collapse into ONE tool group
    // with a name preview + status, collapsed because the run finished, and it
    // expands to the full payload.
    const toolGroups = activity.locator('.agent-step-tools');
    expect(await toolGroups.count()).toBe(1);
    const firstGroup = toolGroups.first();
    const groupState = await firstGroup.evaluate((node) => ({
      open: node.open,
      runStatus: node.getAttribute('data-run-status'),
      count: node.getAttribute('data-tool-count'),
      names: (node.querySelector('.agent-tool-names') || {}).textContent || '',
      status: (node.querySelector('.agent-tool-status') || {}).textContent || '',
      title: (node.querySelector('.agent-tool-title') || {}).textContent || '',
    }));
    // Main restores a disclosure's open state across live re-renders, so a
    // group that was open while its calls ran stays open here; the
    // collapsed-by-default contract is asserted on the completed turn below.
    expect(groupState.runStatus).toBe('done');
    expect(groupState.status).toBe('Done');
    expect(groupState.count).toBe('12');
    expect(groupState.title).toBe('12 tools');
    expect(groupState.names.length).toBeGreaterThan(0);

    await firstGroup.evaluate((node) => { node.open = true; });
    await expect(firstGroup).toHaveAttribute('open', '');
    const groupItem = firstGroup.locator('.memda-live-activity-item').first();
    await groupItem.evaluate((node) => { node.open = true; });
    await expect(groupItem.locator('.memda-tool-detail')).toBeVisible();
    await expect(groupItem.locator('.memda-tool-detail')).toContainText('file-0.js');

    // Requirement 4, completed turn: the same collapsed tool group must render
    // for a finished turn's durable activity card. The history transport can't
    // be driven from here, so render the completed panel through the exported
    // hook that the live path also uses.
    const completedState = await page.evaluate(() => {
      const host = document.createElement('div');
      host.id = 'memda-completed-activity-probe';
      document.body.appendChild(host);
      const panel = window.MemdaSession._renderLiveActivityForTest([
        {
          id: 'done-1',
          name: 'run_shell',
          status: 'done',
          args: { command: 'node build.js', cwd: '/tmp/example-project' },
          summary: 'Build the bundle',
          output: 'build ok',
          duration_ms: 2400,
        },
      ], {
        completed: true,
        segments: [{ kind: 'reasoning', text: 'Plan the build, then run it.' }],
      });
      host.appendChild(panel);
      const group = panel.querySelector('.agent-step-tools');
      const detail = group && group.querySelector('.memda-tool-detail');
      const groupOpen = group ? group.open : null;
      if (group) group.open = true;
      return {
        tag: panel.tagName,
        completed: panel.classList.contains('completed'),
        panelOpen: panel.open,
        hasGroup: !!group,
        groupOpen,
        runStatus: group ? group.getAttribute('data-run-status') : '',
        title: group ? (group.querySelector('.agent-tool-title') || {}).textContent : '',
        status: group ? (group.querySelector('.agent-tool-status') || {}).textContent : '',
        names: group ? (group.querySelector('.agent-tool-names') || {}).textContent : '',
        detailText: detail ? detail.textContent : '',
        legacyGroups: panel.querySelectorAll('.memda-tool-group').length,
      };
    });
    expect(completedState.tag).toBe('DETAILS');
    expect(completedState.completed).toBe(true);
    expect(completedState.panelOpen).toBe(false);
    expect(completedState.hasGroup).toBe(true);
    // A finished run's tool group is collapsed until the reader opens it.
    expect(completedState.groupOpen).toBe(false);
    expect(completedState.runStatus).toBe('done');
    expect(completedState.title).toBe('1 tool');
    expect(completedState.status).toBe('Done');
    expect(completedState.names).toContain('run_shell');
    expect(completedState.detailText).toContain('node build.js');
    expect(completedState.legacyGroups).toBe(0);
    const completedProbeGroup = page.locator('#memda-completed-activity-probe .agent-step-tools');
    await expect(completedProbeGroup).toHaveAttribute('open', '');
    await page.evaluate(() => {
      // Open every <details> between the tool detail and the probe host — the
      // panel and its nested tool group are both disclosures now.
      const detail = document.querySelector('#memda-completed-activity-probe .memda-tool-detail');
      let node = detail && detail.parentElement;
      while (node && node.id !== 'memda-completed-activity-probe') {
        if (node.tagName === 'DETAILS') node.open = true;
        node = node.parentElement;
      }
    });
    await expect(completedProbeGroup.locator('.memda-tool-detail').first()).toBeVisible();

    await page.evaluate((id) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'kill', id }));
    }, sessionId);
  });
});

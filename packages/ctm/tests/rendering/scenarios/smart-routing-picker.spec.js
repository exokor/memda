// @ts-check

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
installRenderIsolation(test);

test.describe('Memda smart routing picker', () => {
  test('auto mode clears a pinned manual Memda model', async ({ page }) => {
    await openCTM(page);

    const id = 'smart-routing-clears-manual-model';
    await page.evaluate(async (sessionId) => {
      const state = window._ctmState;
      const container = document.createElement('div');
      container.className = 'memda-session';
      container.id = 'memda-session-' + sessionId;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(sessionId, {
        _id: sessionId,
        meta: {
          id: sessionId,
          type: 'memda',
          agentType: 'memda',
          label: 'Memda Manual Model',
          cwd: '/tmp/memda-smart-routing-manual',
          model_id: 'claude-opus-4-8',
          model_provider: 'anthropic',
          model_registry_id: 'anthropic:claude-opus-4-8',
          model_provider_id: '',
          model_pinned: true,
        },
        container,
        memdaState: null,
      });
      window.__smartRoutingPickerSent = [];
      const originalSend = state.ws.send.bind(state.ws);
      state.ws.send = (payload) => {
        try {
          const msg = JSON.parse(String(payload));
          if (msg.id === sessionId) {
            window.__smartRoutingPickerSent.push(msg);
            // The server's per-request verdict for a model-change (Apply waits on it).
            if (msg.type === 'model-change') setTimeout(() => window.MemdaSession.handleModelChangeResult({ type: 'model-change-result', id: msg.id, client_request_id: msg.client_request_id, ok: true }), 0);
            return;
          }
        } catch {}
        return originalSend(payload);
      };
      window.MemdaSession.renderSession(sessionId);
      if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(sessionId)) state.tabOrder.push(sessionId);
      window.activateTab(sessionId);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, id);

    const button = page.locator(`.memda-model-picker-btn[data-session-id="${id}"]`).first();
    await expect(button.locator('.memda-model-picker-label')).not.toContainText('Auto');

    await button.click();
    await page.locator('.memda-smart-routing-row', { hasText: 'Agents in this session' }).click();
    // A row only edits the popover draft; Apply commits it. The button keeps the lower-case "auto"
    // token for a routing mode.
    await page.locator('.memda-model-apply').click();
    await expect(button.locator('.memda-model-picker-label')).toContainText('auto Agents');

    const afterClick = await page.evaluate((sessionId) => {
      const session = window._ctmState.sessions.get(sessionId);
      return {
        meta: session?.meta,
        selectedModel: session?.memdaState?.selectedModel,
        selectedModelProviderType: session?.memdaState?.selectedModelProviderType,
        modelManual: session?.memdaState?._modelManual,
        smartRoutingMode: session?.memdaState?.smartRoutingMode,
        sent: window.__smartRoutingPickerSent,
      };
    }, id);

    expect(afterClick.meta.model_id).toBeUndefined();
    expect(afterClick.meta.model_provider).toBeUndefined();
    expect(afterClick.meta.model_registry_id).toBeUndefined();
    expect(afterClick.meta.model_provider_id).toBeUndefined();
    expect(afterClick.meta.model_pinned).toBe(false);
    expect(afterClick.selectedModel).toBe('');
    expect(afterClick.selectedModelProviderType).toBe('');
    expect(afterClick.modelManual).toBe(false);
    expect(afterClick.smartRoutingMode).toBe('agents');
    // Other client senders (e.g. client-health loaf-burst under load) also stamp the active session id.
    expect(afterClick.sent.filter((m) => m.type === 'model-change').at(-1)).toMatchObject({
      type: 'model-change',
      model_id: '',
      model_provider: '',
      model_registry_id: '',
      model_provider_id: '',
      model_route_mode: 'auto',
      pinned: false,
      smartRouting: {
        enabled: true,
        mode: 'agents',
        routeMode: 'agents',
        agentType: '',
      },
    });

    const afterServerEcho = await page.evaluate((sessionId) => {
      const session = window._ctmState.sessions.get(sessionId);
      session.meta.model_id = 'claude-opus-4-8';
      session.meta.model_provider = 'anthropic';
      session.meta.model_registry_id = 'anthropic:claude-opus-4-8';
      session.meta.model_provider_id = 'anthropic';
      session.meta.model_pinned = true;
      session.memdaState.selectedModel = 'claude-opus-4-8';
      session.memdaState.selectedModelProviderType = 'anthropic';
      session.memdaState._modelManual = true;
      window.MemdaSession.syncModelButtons(sessionId);
      window.MemdaSession.handleModel({
        type: 'memda-model',
        id: sessionId,
        model_id: null,
        model_provider: null,
        model_registry_id: '',
        model_provider_id: '',
        model_pinned: false,
        smartRouting: {
          enabled: true,
          mode: 'manager',
          agentType: 'codex',
        },
      });
      return {
        label: document.querySelector(`.memda-model-picker-btn[data-session-id="${sessionId}"] .memda-model-picker-label`)?.textContent || '',
        meta: session.meta,
        selectedModel: session.memdaState.selectedModel,
        selectedModelProviderType: session.memdaState.selectedModelProviderType,
        modelManual: session.memdaState._modelManual,
        smartRoutingMode: session.memdaState.smartRoutingMode,
        smartRoutingAgentType: session.memdaState.smartRoutingAgentType,
      };
    }, id);

    expect(afterServerEcho.label).toContain('auto Manager'); // lower-case "auto" token
    expect(afterServerEcho.meta.model_id).toBeUndefined();
    expect(afterServerEcho.meta.model_provider).toBeUndefined();
    expect(afterServerEcho.meta.model_registry_id).toBeUndefined();
    expect(afterServerEcho.meta.model_provider_id).toBeUndefined();
    expect(afterServerEcho.meta.model_pinned).toBe(false);
    expect(afterServerEcho.selectedModel).toBe('');
    expect(afterServerEcho.selectedModelProviderType).toBe('');
    expect(afterServerEcho.modelManual).toBe(false);
    expect(afterServerEcho.smartRoutingMode).toBe('manager');
    expect(afterServerEcho.smartRoutingAgentType).toBe('codex');

    const afterSessionListDefault = await page.evaluate(async (sessionId) => {
      const session = window._ctmState.sessions.get(sessionId);
      await window.onSessionsList({
        restoring: false,
        sessions: [{
          ...(session.meta || {}),
          id: sessionId,
          type: 'memda',
          nativeMemdaSession: true,
          label: 'Memda Manual Model',
          title: 'Memda Manual Model',
          cwd: '/tmp/memda-smart-routing-manual',
          model_id: 'gpt-5.5-pro',
          model_provider: 'openai',
          model_registry_id: 'openai:gpt-5.5-pro',
          model_provider_id: 'openai',
          model_pinned: false,
        }],
      });
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return {
        label: document.querySelector(`.memda-model-picker-btn[data-session-id="${sessionId}"] .memda-model-picker-label`)?.textContent || '',
        meta: session.meta,
        selectedModel: session.memdaState.selectedModel,
        selectedModelProviderType: session.memdaState.selectedModelProviderType,
        modelManual: session.memdaState._modelManual,
        smartRoutingMode: session.memdaState.smartRoutingMode,
        smartRoutingAgentType: session.memdaState.smartRoutingAgentType,
      };
    }, id);

    expect(afterSessionListDefault.label).toContain('auto Manager');
    expect(afterSessionListDefault.meta.model_id || '').toBe('');
    expect(afterSessionListDefault.meta.model_provider || '').toBe('');
    expect(afterSessionListDefault.meta.model_registry_id || '').toBe('');
    expect(afterSessionListDefault.meta.model_provider_id || '').toBe('');
    expect(afterSessionListDefault.meta.model_pinned).toBe(false);
    expect(afterSessionListDefault.selectedModel).toBe('');
    expect(afterSessionListDefault.selectedModelProviderType).toBe('');
    expect(afterSessionListDefault.modelManual).toBe(false);
    expect(afterSessionListDefault.smartRoutingMode).toBe('manager');
    expect(afterSessionListDefault.smartRoutingAgentType).toBe('codex');
  });

  test('auto mode rows update manager mode and agent filter', async ({ page }) => {
    await openCTM(page);

    const id = 'smart-routing-picker-ui';
    await page.evaluate(async (sessionId) => {
      const state = window._ctmState;
      const container = document.createElement('div');
      container.className = 'memda-session';
      container.id = 'memda-session-' + sessionId;
      document.getElementById('terminal-area').appendChild(container);
      state.sessions.set(sessionId, {
        _id: sessionId,
        meta: {
          id: sessionId,
          type: 'memda',
          agentType: 'memda',
          label: 'Memda Smart Routing',
          cwd: '/tmp/memda-smart-routing-picker',
          model_id: '',
          model_provider: '',
          model_pinned: false,
        },
        container,
        memdaState: null,
      });
      window.__smartRoutingPickerSent = [];
      const originalSend = state.ws.send.bind(state.ws);
      state.ws.send = (payload) => {
        try {
          const msg = JSON.parse(String(payload));
          if (msg.id === sessionId) {
            window.__smartRoutingPickerSent.push(msg);
            // The server's per-request verdict for a model-change (Apply waits on it).
            if (msg.type === 'model-change') setTimeout(() => window.MemdaSession.handleModelChangeResult({ type: 'model-change-result', id: msg.id, client_request_id: msg.client_request_id, ok: true }), 0);
            return;
          }
        } catch {}
        return originalSend(payload);
      };
      window.MemdaSession.renderSession(sessionId);
      if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(sessionId)) state.tabOrder.push(sessionId);
      window.activateTab(sessionId);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, id);

    const button = page.locator(`.memda-model-picker-btn[data-session-id="${id}"]`).first();
    await expect(button.locator('.memda-model-picker-label')).toContainText('auto Models'); // lower-case "auto" token

    await button.click();
    await expect(page.locator('.memda-smart-routing-row')).toHaveCount(4);
    await expect(page.locator('.memda-smart-routing-row')).toContainText([
      /Models in this session/,
      /Agents in this session/,
      /Models plus agents/,
      /Manager of active sessions/,
    ]);
    await expect(page.locator('.memda-smart-routing-row', { hasText: 'Agents in this session' })).toContainText('Soon');
    await expect(page.locator('.memda-smart-routing-row', { hasText: 'Models plus agents' })).toContainText('Soon');

    await page.locator('.memda-smart-routing-row', { hasText: 'Manager of active sessions' }).click();
    await expect(page.locator('.memda-smart-routing-agent-filter')).toBeVisible();

    await page.locator('.memda-smart-routing-agent-btn', { hasText: 'Codex' }).click();
    await expect(page.locator('.memda-smart-routing-agent-btn.selected')).toHaveText('Codex');
    // Rows and the agent filter edit the draft; Apply commits it and updates the button.
    await page.locator('.memda-model-apply').click();
    await expect(button.locator('.memda-model-picker-label')).toContainText('auto Manager');

    const state = await page.evaluate((sessionId) => {
      const session = window._ctmState.sessions.get(sessionId);
      return {
        mode: session?.memdaState?.smartRoutingMode,
        agentType: session?.memdaState?.smartRoutingAgentType,
        sent: window.__smartRoutingPickerSent,
      };
    }, id);

    expect(state.mode).toBe('manager');
    expect(state.agentType).toBe('codex');
    expect(state.sent.filter((m) => m.type === 'model-change').at(-1)).toMatchObject({
      type: 'model-change',
      smartRouting: {
        enabled: true,
        mode: 'manager',
        routeMode: 'manager',
        agentType: 'codex',
      },
    });
  });
});

// @ts-check

const { test, expect } = require('@playwright/test');
const { fulfillPagedCodingCatalog } = require('../helpers/paged-registry');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');
const { installMemdaHistoryAdmission } = require('../helpers/memda-history');
installRenderIsolation(test);

async function installLowerHistorySpy(page) {
  await page.evaluate(() => {
    window.__memdaLowerHistoryRequests = [];
    const state = window._ctmState;
    const originalSend = state.ws.send.bind(state.ws);
    state.ws.send = (payload) => {
      try {
        const msg = JSON.parse(String(payload));
        if (msg.type === 'memda-history-request') {
          window.__memdaLowerHistoryRequests.push(msg);
          return;
        }
      } catch { /* expected: non-JSON websocket payloads retain original transport passthrough */ }
      return originalSend(payload);
    };
  });
}

async function mountSyntheticMemdaSession(page, sessionId) {
  await page.evaluate((id) => {
    window.__memdaSent = [];
    window.__memdaHistoryRequests = [];
    const state = window._ctmState;
    const originalSend = state.ws.send.bind(state.ws);
    state.ws.send = (payload) => {
      try {
        const msg = JSON.parse(String(payload));
        if (msg.type === 'memda-message' || msg.type === 'memda-cancel') {
          window.__memdaSent.push(msg);
          return;
        }
        if (msg.type === 'memda-history-request' && msg.id === id) {
          // This session exists only in the browser. Let unrelated requests
          // reach the enclosing transport spy (or the real server).
          window.__memdaHistoryRequests.push(msg);
          return;
        }
      } catch {}
      return originalSend(payload);
    };

    const container = document.createElement('div');
    container.className = 'memda-session';
    container.id = 'memda-session-' + id;
    document.getElementById('terminal-area').appendChild(container);
    state.sessions.set(id, {
      meta: {
        label: 'Memda Branching',
        cwd: '/tmp/memda-branching',
        type: 'memda',
        agentType: 'memda',
        chatSessionId: 'chat-' + id,
        model_id: 'fake-model',
        model_provider: 'fake',
      },
      container,
      memdaState: null,
    });
    if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(id)) state.tabOrder.push(id);
    window.MemdaSession.renderSession(id);
    window.activateTab(id);
    window.__admitMemdaHistory({
      id,
      messages: [
        { role: 'user', content: 'first prompt', historyRowUuid: id + ':linear-first-prompt', timestamp: Date.now() - 4000 },
        { role: 'assistant', content: 'first answer', historyRowUuid: id + ':linear-first-answer', timestamp: Date.now() - 3000 },
        { role: 'user', content: 'second prompt', historyRowUuid: id + ':linear-second-prompt', timestamp: Date.now() - 2000 },
        { role: 'assistant', content: 'second answer', historyRowUuid: id + ':linear-second-answer', timestamp: Date.now() - 1000 },
      ],
    });
  }, sessionId);
}

// Tree mode (the only branch model): mount a session whose durable history is a
// parentUuid TREE (every message carries uuid + parentUuid). The view is projected
// from the tree, the pager is a node's sibling set, and paging moves a head-leaf
// pointer — no index-keyed branch blob involved.
async function mountTreeMemdaSession(page, sessionId, messages) {
  await page.evaluate(({ id, messages }) => {
    window.__memdaSent = [];
    window.__memdaHistoryRequests = [];
    const state = window._ctmState;
    const originalSend = state.ws.send.bind(state.ws);
    state.ws.send = (payload) => {
      try {
        const msg = JSON.parse(String(payload));
        if (msg.type === 'memda-message' || msg.type === 'memda-cancel') { window.__memdaSent.push(msg); return; }
        if (msg.type === 'memda-history-request' && msg.id === id) {
          window.__memdaHistoryRequests.push(msg);
          return;
        }
      } catch {}
      return originalSend(payload);
    };
    const container = document.createElement('div');
    container.className = 'memda-session';
    container.id = 'memda-session-' + id;
    document.getElementById('terminal-area').appendChild(container);
    state.sessions.set(id, {
      meta: { label: 'Memda Tree', cwd: '/tmp/memda-tree', type: 'memda', agentType: 'memda', chatSessionId: 'chat-' + id, model_id: 'fake-model', model_provider: 'fake' },
      container, memdaState: null,
    });
    if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(id)) state.tabOrder.push(id);
    window.MemdaSession.renderSession(id);
    window.activateTab(id);
    window.__admitMemdaHistory({ id, messages });
  }, { id: sessionId, messages });
}

test.describe('Memda session prompt branching', () => {
  test.describe.configure({ timeout: 120_000 });

  test.beforeEach(async ({ page }) => {
    await installMemdaHistoryAdmission(page);
    await page.route('**/api/models/coding-catalog**', async (route) => {
      await fulfillPagedCodingCatalog(route, { source: 'catalog', models: [], providers: [], counts: { models: 0, providers: 0, configured_routes: 0, live: 0 } });
    });
    await page.route('**/api/memda/chat/branch-state**', async (route) => {
      const req = route.request();
      if (req.method() === 'POST') {
        const body = req.postDataJSON();
        await page.evaluate((payload) => {
          window.__memdaBranchPosts = window.__memdaBranchPosts || [];
          window.__memdaBranchPosts.push(payload);
        }, body);
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: { ok: true } }) });
        return;
      }
      await route.fallback();
    });
    await page.route('**/api/memda/chat/branches**', async (route) => {
      const req = route.request();
      if (req.method() === 'POST') {
        await page.evaluate(() => {
          window.__memdaLegacyBranchPosts = (window.__memdaLegacyBranchPosts || 0) + 1;
        });
        await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'legacy branch POST is not expected' }) });
        return;
      }
      // GET: tree-only — the only persisted branch state is the head-leaf pointer.
      // A test can arm window.__memdaBranchSnapshot ({ head_uuid }) to simulate a
      // reload that restores a previously-selected branch head.
      const snapshot = await page.evaluate(() => window.__memdaBranchSnapshot || { head_uuid: '' });
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ data: snapshot }),
      });
    });
    await openCTM(page);
  });

  test('synthetic tree mount owns its scoped history request and preserves injected history', async ({ page }) => {
    const sessionId = 'memda-scoped-tree-history-fixture';
    const otherSessionId = 'memda-unrelated-tree-history';
    await installLowerHistorySpy(page);
    await mountTreeMemdaSession(page, sessionId, [
      { role: 'user', content: 'SCOPED-HISTORY-PROMPT', uuid: 'u1', parentUuid: null, timestamp: 1 },
      { role: 'assistant', content: 'SCOPED-HISTORY-REPLY', uuid: 'a1', parentUuid: 'u1', timestamp: 2 },
    ]);

    await expect.poll(async () => page.evaluate((id) => (
      window.__memdaHistoryRequests.some((msg) => msg.type === 'memda-history-request' && msg.id === id)
    ), sessionId)).toBe(true);
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('SCOPED-HISTORY-PROMPT');
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('SCOPED-HISTORY-REPLY');
    await expect.poll(async () => page.evaluate((id) => (
      window.__memdaLowerHistoryRequests.filter((msg) => msg.id === id).length
    ), sessionId)).toBe(0);
    await page.evaluate((id) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'memda-history-request', id }));
    }, otherSessionId);
    await expect.poll(async () => page.evaluate((id) => (
      window.__memdaLowerHistoryRequests.filter((msg) => msg.id === id).length
    ), otherSessionId)).toBe(1);
  });

  test('synthetic linear mount owns its scoped history request and preserves injected history', async ({ page }) => {
    const sessionId = 'memda-scoped-linear-history-fixture';
    const otherSessionId = 'memda-unrelated-linear-history';
    await installLowerHistorySpy(page);
    await mountSyntheticMemdaSession(page, sessionId);

    await expect.poll(async () => page.evaluate((id) => (
      window.__memdaHistoryRequests.some((msg) => msg.type === 'memda-history-request' && msg.id === id)
    ), sessionId)).toBe(true);
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('first prompt');
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('first answer');
    const durableRows = await page.evaluate((id) => window._ctmState.sessions.get(id).memdaState.messages
      .map(({ uuid, historyRowUuid }) => ({ uuid, historyRowUuid })), sessionId);
    expect(durableRows).toHaveLength(4);
    expect(durableRows.every((row) => row.uuid === undefined)).toBe(true);
    expect(durableRows.map((row) => row.historyRowUuid)).toEqual([
      `${sessionId}:linear-first-prompt`,
      `${sessionId}:linear-first-answer`,
      `${sessionId}:linear-second-prompt`,
      `${sessionId}:linear-second-answer`,
    ]);
    await expect.poll(async () => page.evaluate((id) => (
      window.__memdaLowerHistoryRequests.filter((msg) => msg.id === id).length
    ), sessionId)).toBe(0);
    await page.evaluate((id) => {
      window._ctmState.ws.send(JSON.stringify({ type: 'memda-history-request', id }));
    }, otherSessionId);
    await expect.poll(async () => page.evaluate((id) => (
      window.__memdaLowerHistoryRequests.filter((msg) => msg.id === id).length
    ), otherSessionId)).toBe(1);
  });

  test('deletes one prompt family through preflight and bodyless hard purge', async ({ page }) => {
    const sessionId = 'memda-branch-delete';
    await page.evaluate(() => { window.__memdaPurgeRequests = []; });
    await page.route(`**/api/memda/conversations/chat-${sessionId}/prompts/**`, async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (request.method() === 'GET' && url.pathname.endsWith('/purge-readiness')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers: { 'Cache-Control': 'no-store' },
          body: JSON.stringify({ ready: true, absent: false, reasons: [] }),
        });
        return;
      }
      await page.evaluate((entry) => window.__memdaPurgeRequests.push(entry), {
        method: request.method(),
        path: url.pathname,
        body: request.postData(),
        headers: request.headers(),
      });
      if (url.pathname.endsWith('/purge-intents')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          headers: { ETag: '"generation-1"', 'Cache-Control': 'no-store' },
          body: JSON.stringify({
            intentId: 'purge-intent-1',
            impact: { versions: 1, responses: 1, laterTurns: 1, attachments: 0 },
          }),
        });
        return;
      }
      await route.fulfill({ status: 204, body: '' });
    });
    // Tree session: u1 a1 u2 a2 (linear chain via parentUuid).
    await mountTreeMemdaSession(page, sessionId, [
      { role: 'user', content: 'DEL-ONE-P', uuid: 'u1', parentUuid: null, timestamp: 1 },
      { role: 'assistant', content: 'DEL-ONE-A', uuid: 'a1', parentUuid: 'u1', timestamp: 2 },
      { role: 'user', content: 'DEL-TWO-P', uuid: 'u2', parentUuid: 'a1', timestamp: 3 },
      { role: 'assistant', content: 'DEL-TWO-A', uuid: 'a2', parentUuid: 'u2', timestamp: 4 },
    ]);
    await expect(page.locator(`#memda-messages-${sessionId} .memda-msg[data-memda-role="user"]`)).toHaveCount(2);

    const userPrompts = page.locator(`#memda-messages-${sessionId} .memda-msg[data-memda-role="user"]`);
    await userPrompts.nth(1).hover();
    await userPrompts.nth(1).getByLabel('Delete prompt').click();

    const dialog = page.getByRole('alertdialog', { name: 'Delete this prompt everywhere?' });
    await expect(dialog).toContainText('This cannot be undone.');
    await expect(dialog).toContainText('Prompt versions: 1');
    await expect(dialog).toContainText('Dependent messages: 1');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await dialog.getByRole('button', { name: 'Delete prompt everywhere' }).click();

    await expect.poll(async () => page.evaluate(() => window.__memdaPurgeRequests.length)).toBe(2);
    const requests = await page.evaluate(() => window.__memdaPurgeRequests);
    expect(requests[0].method).toBe('POST');
    expect(requests[1].method).toBe('DELETE');
    expect(requests[1].body).toBeNull();
    expect(requests[1].headers['if-match']).toBe('"generation-1"');
    expect(requests[1].headers['x-ctm-purge-intent']).toBe('purge-intent-1');
    expect(requests[1].headers['idempotency-key']).toBeTruthy();
    await expect.poll(async () => page.evaluate(() => window.__memdaLegacyBranchPosts || 0)).toBe(0);
  });

  test('Activity exposes no restore, erase, or attempt-delete controls', async ({ page }) => {
    const sessionId = 'memda-no-restore-activity';
    await page.route(`**/api/memda/conversations/chat-${sessionId}**`, async (route) => {
      const url = new URL(route.request().url());
      let data;
      if (url.pathname.endsWith('/activity')) {
        data = [{ id: 'e-delete', event_type: 'turn_deleted', entity_type: 'turn', entity_id: 't2', created_at: '2026-07-13T00:00:00Z' }];
      } else if (url.pathname.endsWith('/context')) data = [];
      else if (url.pathname.endsWith('/lineage')) data = { session: { id: `chat-${sessionId}` }, parent: null, children: [] };
      else data = { session: { id: `chat-${sessionId}` }, turns: [
        { id: 't1', prompt: 'RESTORE-ONE-P', source_message_id: 'u1', deleted: false, attempts: [{ id: 'at1', response: 'RESTORE-ONE-A', source_message_id: 'a1', deleted: false }] },
        { id: 't2', prompt: 'RESTORE-TWO-P', parent_turn_id: 't1', source_message_id: 'u2', deleted: true, attempts: [{ id: 'at2', response: 'RESTORE-TWO-A', source_message_id: 'a2', deleted: false }] },
      ] };
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data }) });
    });
    await mountTreeMemdaSession(page, sessionId, [
      { role: 'user', content: 'RESTORE-ONE-P', uuid: 'u1', parentUuid: null, timestamp: 1 },
      { role: 'assistant', content: 'RESTORE-ONE-A', uuid: 'a1', parentUuid: 'u1', timestamp: 2 },
      { role: 'user', content: 'RESTORE-TWO-P', uuid: 'u2', parentUuid: 'a1', timestamp: 3 },
      { role: 'assistant', content: 'RESTORE-TWO-A', uuid: 'a2', parentUuid: 'u2', timestamp: 4 },
    ]);
    await page.locator(`#memda-session-${sessionId} .memda-session-inline-activity`).evaluate((node) => { node.open = true; });
    await expect(page.getByRole('button', { name: /Restore/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Erase/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Delete attempt/ })).toHaveCount(0);
  });

  test('edit and resend grafts an optimistic sibling and sends only the active path', async ({ page }) => {
    const sessionId = 'memda-branch-edit';
    await mountTreeMemdaSession(page, sessionId, [
      { role: 'user', content: 'EDIT-ONE-P', uuid: 'u1', parentUuid: null, timestamp: 1 },
      { role: 'assistant', content: 'EDIT-ONE-A', uuid: 'a1', parentUuid: 'u1', timestamp: 2 },
      { role: 'user', content: 'EDIT-TWO-P', uuid: 'u2', parentUuid: 'a1', timestamp: 3 },
      { role: 'assistant', content: 'EDIT-TWO-A', uuid: 'a2', parentUuid: 'u2', timestamp: 4 },
    ]);

    const firstUser = page.locator(`#memda-messages-${sessionId} .memda-msg[data-memda-role="user"]`).first();
    await firstUser.hover();
    await firstUser.getByLabel('Edit and resend prompt').click();
    await page.locator(`#memda-session-${sessionId} .memda-edit-input`).fill('edited prompt one');
    await page.locator(`#memda-session-${sessionId} .memda-edit-actions`).getByText('Send').click();

    // Conversation is the default view, so the optimistic edit immediately projects
    // only the edited sibling and its inherited context.
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('edited prompt one');
    await expect(page.locator(`#memda-messages-${sessionId}`)).not.toContainText('EDIT-ONE-A');
    await expect(page.locator(`#memda-messages-${sessionId}`)).not.toContainText('EDIT-TWO-P');
    await expect(page.locator(`#memda-messages-${sessionId} .memda-branch-label`).first()).toHaveText('2/2');

    const sent = await page.evaluate(() => window.__memdaSent.at(-1));
    expect(sent.text).toBe('edited prompt one');
    expect(sent.branchEdit).toBe(true);
    expect(sent.parentUuid).toBe(null); // u1's parent (root) → the edited node is u1's sibling
    expect(sent.forkedFromMessageId).toBe('u1');
    expect(sent.contextMessages.map((m) => m.content)).toEqual(['edited prompt one']);

    await page.evaluate((id) => {
      window.MemdaSession.handleResponse({ id, content: 'edited answer one', model: 'fake-model' });
    }, sessionId);
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('edited answer one');

    // Page back to the original branch: the whole old tail returns, pager 1/2.
    await page.locator(`#memda-messages-${sessionId} .memda-branch-nav`).first().getByLabel('Previous prompt version').click();
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('EDIT-ONE-P');
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('EDIT-TWO-A');
    await expect(page.locator(`#memda-messages-${sessionId}`)).not.toContainText('edited answer one');
    await expect(page.locator(`#memda-messages-${sessionId} .memda-branch-label`).first()).toHaveText('1/2');
  });

  test('explicit overflow fork opens a real child session without using edit', async ({ page }) => {
    const sessionId = 'memda-explicit-fork';
    await page.route(`**/api/memda/conversations/chat-${sessionId}/fork`, async (route) => {
      const body = route.request().postDataJSON();
      await page.evaluate((payload) => { window.__memdaForkPost = payload; }, body);
      // The real CTM endpoint materializes the child before returning. Mirror the
      // resulting session-list update so activateMaterializedChildSession can open it.
      await page.evaluate(() => {
        const childId = 'fork-child-ctm';
        const state = window._ctmState;
        const container = document.createElement('div');
        container.className = 'memda-session';
        container.id = 'memda-session-' + childId;
        document.getElementById('terminal-area').appendChild(container);
        state.sessions.set(childId, {
          meta: {
            label: 'Memda fork child', cwd: '/tmp/memda-tree', type: 'memda',
            agentType: 'memda', chatSessionId: 'fork-child-conversation',
          },
          container,
          memdaState: null,
        });
        if (Array.isArray(state.tabOrder) && !state.tabOrder.includes(childId)) state.tabOrder.push(childId);
      });
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          data: {
            id: 'fork-child-conversation',
            ctmSessionId: 'fork-child-ctm',
            chatSessionId: 'fork-child-conversation',
            cwd: '/tmp/memda-tree',
            title: 'Memda fork child',
          },
        }),
      });
    });
    await mountTreeMemdaSession(page, sessionId, [
      { role: 'user', content: 'FORK-ROOT-P', uuid: 'u1', parentUuid: null, timestamp: 1 },
      { role: 'assistant', content: 'FORK-ROOT-A', uuid: 'a1', parentUuid: 'u1', timestamp: 2 },
      { role: 'user', content: 'FORK-HERE-P', uuid: 'u2', parentUuid: 'a1', timestamp: 3 },
      { role: 'assistant', content: 'FORK-HERE-A', uuid: 'a2', parentUuid: 'u2', timestamp: 4 },
    ]);

    const secondUser = page.locator(`#memda-messages-${sessionId} .memda-msg[data-memda-role="user"]`).nth(1);
    await secondUser.hover();
    await secondUser.getByLabel('More prompt actions').click();
    await secondUser.getByLabel('Branch to new session').click();

    expect(await page.evaluate(() => window.__memdaForkPost)).toEqual({
      source_message_id: 'u2',
      fork_mode: 'conversation_only',
    });
    await expect.poll(async () => page.evaluate(() => window._ctmState.sessions.has('fork-child-ctm'))).toBe(true);
    await expect(page.locator('#memda-session-fork-child-ctm')).toHaveCount(1);
  });

  // The append-only jsonl keeps the OLD exchange, so a reload replays a linear durable
  // transcript (old + edited sibling). The tree must project ONLY the active path (from
  // the restored head pointer), so the old prompt+response stay behind 1/2 instead of
  // leaking back as a duplicate bubble.
  test('reload after edit does not resurrect the old exchange as a duplicate', async ({ page }) => {
    const sessionId = 'memda-branch-reload';
    // Durable replay AFTER editing the SECOND prompt: u1 a1 u2 a2 (old) + ue ae (edited
    // sibling of u2 under a1). The persisted head pointer (ae) selects the edited branch.
    await page.evaluate(() => { window.__memdaBranchSnapshot = { head_uuid: 'ae' }; });
    await mountTreeMemdaSession(page, sessionId, [
      { role: 'user', content: 'RL-ONE-P', uuid: 'u1', parentUuid: null, timestamp: 1 },
      { role: 'assistant', content: 'RL-ONE-A', uuid: 'a1', parentUuid: 'u1', timestamp: 2 },
      { role: 'user', content: 'RL-TWO-P', uuid: 'u2', parentUuid: 'a1', timestamp: 3 },
      { role: 'assistant', content: 'RL-TWO-A', uuid: 'a2', parentUuid: 'u2', timestamp: 4 },
      { role: 'user', content: 'RL-EDIT-P', uuid: 'ue', parentUuid: 'a1', timestamp: 5 },
      { role: 'assistant', content: 'RL-EDIT-A', uuid: 'ae', parentUuid: 'ue', timestamp: 6 },
    ]);

    // Active path (head ae): u1, a1, ue, ae. The old u2/a2 sub-thread is hidden, pager 2/2.
    await expect(page.locator(`#memda-messages-${sessionId} .memda-branch-label`).first()).toHaveText('2/2');
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('RL-EDIT-P');
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('RL-EDIT-A');
    await expect(page.locator(`#memda-messages-${sessionId}`)).not.toContainText('RL-TWO-P');
    await expect(page.locator(`#memda-messages-${sessionId}`)).not.toContainText('RL-TWO-A');
    await expect(page.locator(`#memda-messages-${sessionId} .memda-msg[data-memda-role="user"]`)).toHaveCount(2);

    // Paging back still reveals the whole old tail.
    await page.locator(`#memda-messages-${sessionId} .memda-branch-nav`).first().getByLabel('Previous prompt version').click();
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('RL-TWO-P');
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('RL-TWO-A');
    await expect(page.locator(`#memda-messages-${sessionId}`)).not.toContainText('RL-EDIT-A');
    await expect(page.locator(`#memda-messages-${sessionId} .memda-branch-label`).first()).toHaveText('1/2');
  });

  test('reload after editing the first prompt keeps the edited root branch active', async ({ page }) => {
    const sessionId = 'memda-root-edit-reload';
    await page.evaluate(() => { window.__memdaBranchSnapshot = { head_uuid: 'a1b' }; });
    await mountTreeMemdaSession(page, sessionId, [
      { role: 'user', content: 'ROOT-OLD-P', uuid: 'u1', timestamp: 1, displayParentUuid: '' },
      { role: 'assistant', content: 'ROOT-OLD-A', uuid: 'a1', parentUuid: 'u1', timestamp: 2, displayParentUuid: 'u1' },
      {
        role: 'user', content: 'ROOT-EDIT-P', uuid: 'u1b', timestamp: 3, displayParentUuid: '',
        metadata: { branchEdit: true, forkedFromMessageId: 'u1' },
      },
      { role: 'assistant', content: 'ROOT-EDIT-A', uuid: 'a1b', parentUuid: 'u1b', timestamp: 4, displayParentUuid: 'u1b' },
    ]);

    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('ROOT-EDIT-P');
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('ROOT-EDIT-A');
    await expect(page.locator(`#memda-messages-${sessionId}`)).not.toContainText('ROOT-OLD-P');
    await expect(page.locator(`#memda-messages-${sessionId}`)).not.toContainText('ROOT-OLD-A');
    await expect(page.locator(`#memda-messages-${sessionId} .memda-msg[data-memda-role="user"]`)).toHaveCount(1);
    await expect(page.locator(`#memda-messages-${sessionId} .memda-branch-label`)).toHaveText('2/2');

    await page.locator(`#memda-messages-${sessionId} .memda-branch-nav`).getByLabel('Previous prompt version').click();
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('ROOT-OLD-P');
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('ROOT-OLD-A');
    await expect(page.locator(`#memda-messages-${sessionId}`)).not.toContainText('ROOT-EDIT-P');
    await expect(page.locator(`#memda-messages-${sessionId} .memda-branch-label`)).toHaveText('1/2');
  });

  // Phase 2: durable parentUuid-tree projection (flag on). A linear durable replay
  // that contains an edit sibling must render ONLY the active path, expose the
  // pager from the tree, and page the whole sub-thread by moving the head leaf.
  test('tree mode projects the active path and pages by head-leaf', async ({ page }) => {
    const sessionId = 'memda-tree';
    // Durable jsonl order: u1 a1 u2 a2 (old), then edit sibling u2b a2b. u2b shares
    // u2's parent (a1) so they are siblings; a2b is the newest leaf => active.
    // Non-overlapping labels so contains/not-contains can't alias as substrings.
    await mountTreeMemdaSession(page, sessionId, [
      { role: 'user', content: 'PROMPT-ONE', uuid: 'u1', parentUuid: null, timestamp: 1 },
      { role: 'assistant', content: 'REPLY-ONE', uuid: 'a1', parentUuid: 'u1', timestamp: 2 },
      { role: 'user', content: 'PROMPT-TWO-OLD', uuid: 'u2', parentUuid: 'a1', timestamp: 3 },
      { role: 'assistant', content: 'REPLY-TWO-OLD', uuid: 'a2', parentUuid: 'u2', timestamp: 4 },
      { role: 'user', content: 'PROMPT-TWO-NEW', uuid: 'u2b', parentUuid: 'a1', timestamp: 5 },
      { role: 'assistant', content: 'REPLY-TWO-NEW', uuid: 'a2b', parentUuid: 'u2b', timestamp: 6 },
    ]);

    // Active path = newest leaf a2b => u1, a1, u2b, a2b. Old u2/a2 are hidden.
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('PROMPT-TWO-NEW');
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('REPLY-TWO-NEW');
    await expect(page.locator(`#memda-messages-${sessionId}`)).not.toContainText('PROMPT-TWO-OLD');
    await expect(page.locator(`#memda-messages-${sessionId}`)).not.toContainText('REPLY-TWO-OLD');
    await expect(page.locator(`#memda-messages-${sessionId} .memda-msg[data-memda-role="user"]`)).toHaveCount(2);
    await expect(page.locator(`#memda-messages-${sessionId} .memda-branch-label`)).toHaveText('2/2');

    // Page back: head moves to the old sibling's leaf (a2) => u1, a1, u2, a2.
    await page.locator(`#memda-messages-${sessionId} .memda-branch-nav`).getByLabel('Previous prompt version').click();
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('PROMPT-TWO-OLD');
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('REPLY-TWO-OLD');
    await expect(page.locator(`#memda-messages-${sessionId}`)).not.toContainText('PROMPT-TWO-NEW');
    await expect(page.locator(`#memda-messages-${sessionId} .memda-branch-label`)).toHaveText('1/2');

    // The head-leaf pointer is persisted (a2) for durability across reloads.
    await expect.poll(async () => page.evaluate(() => (window.__memdaBranchPosts.at(-1) || {}).head_uuid)).toBe('a2');
  });

  // Phase 2: editing a tree-mode prompt sends branchEdit + the edited node's parent
  // so the server appends the new prompt as a SIBLING in the append-only jsonl.
  test('tree mode edit sends a sibling parentUuid to the server', async ({ page }) => {
    const sessionId = 'memda-tree-edit';
    await mountTreeMemdaSession(page, sessionId, [
      { role: 'user', content: 'one', uuid: 'u1', parentUuid: null, timestamp: 1 },
      { role: 'assistant', content: 'answer one', uuid: 'a1', parentUuid: 'u1', timestamp: 2 },
      { role: 'user', content: 'two', uuid: 'u2', parentUuid: 'a1', timestamp: 3 },
      { role: 'assistant', content: 'answer two', uuid: 'a2', parentUuid: 'u2', timestamp: 4 },
    ]);

    const secondUser = page.locator(`#memda-messages-${sessionId} .memda-msg[data-memda-role="user"]`).nth(1);
    await secondUser.hover();
    await secondUser.getByLabel('Edit and resend prompt').click();
    await page.locator(`#memda-session-${sessionId} .memda-edit-input`).fill('two edited');
    await page.locator(`#memda-session-${sessionId} .memda-edit-actions`).getByText('Send').click();

    await expect.poll(async () => page.evaluate(() => (window.__memdaSent.at(-1) || {}).text)).toBe('two edited');
    const sent = await page.evaluate(() => window.__memdaSent.at(-1));
    expect(sent.branchEdit).toBe(true);
    expect(sent.parentUuid).toBe('a1'); // edited node u2's parent = a1 (its sibling anchor)
  });

  // Stable-message-id Phase A: sending a queued prompt must not show it twice. The
  // shared queue component shows the sending item; the server echoes the dispatched
  // message with the durable message uuid + queue item id. The queue item is retired,
  // one durable bubble is kept, and a duplicate echo is a no-op.
  test('queue dispatch echo retires the shared queue item without duplicating the prompt', async ({ page }) => {
    const sessionId = 'memda-queue-dup';
    await mountSyntheticMemdaSession(page, sessionId);

    // Queue an item and mark it sending: one shared queue item appears.
    const queuedCount = await page.evaluate((id) => {
      window.MemdaSession.handleQueueState({
        id, sessionId: id,
        items: [{ id: 'q1', text: 'queued prompt', status: 'sending' }],
        currentIndex: 0,
      });
      return document.querySelectorAll(`#memda-queue-preview-${id} .agent-ui-queue-item`).length;
    }, sessionId);
    expect(queuedCount).toBe(1);
    await expect(page.locator(`#memda-messages-${sessionId} .memda-msg-pending`)).toHaveCount(0);

    // Server echoes the dispatched message back with the durable uuid + queue item id.
    await page.evaluate((id) => {
      window.MemdaSession.handleUser({ id, content: 'queued prompt', messageUuid: 'mu1', queueItemId: 'q1', timestamp: Date.now() });
    }, sessionId);

    // The delivered queue item is gone; exactly one real user bubble carries the prompt.
    await expect(page.locator(`#memda-queue-preview-${sessionId} .agent-ui-queue-item`)).toHaveCount(0);
    const promptBubbles = page.locator(`#memda-messages-${sessionId} .memda-msg[data-memda-role="user"]`, { hasText: 'queued prompt' });
    await expect(promptBubbles).toHaveCount(1);

    // A duplicate echo of the SAME uuid stays a single bubble (idempotent upsert-by-id).
    await page.evaluate((id) => {
      window.MemdaSession.handleUser({ id, content: 'queued prompt', messageUuid: 'mu1', queueItemId: 'q1', timestamp: Date.now() });
    }, sessionId);
    await expect(promptBubbles).toHaveCount(1);
  });

  // Phase B: a direct send generates a stable client message id, stamps it on the
  // optimistic bubble, and sends it so the server can use it as the jsonl uuid — so the
  // optimistic, durable, and any echoed copy all share one identity.
  test('direct send stamps a stable client message id on the optimistic bubble and the payload', async ({ page }) => {
    const sessionId = 'memda-direct-id';
    await mountSyntheticMemdaSession(page, sessionId);

    await page.evaluate((id) => {
      const root = document.getElementById('memda-session-' + id);
      const ta = root.querySelector('.memda-input');
      ta.value = 'a direct prompt';
      window.MemdaSession.sendMessage(id);
    }, sessionId);

    // The memda-message payload carries a stable clientMessageId…
    await expect.poll(async () => page.evaluate(() => {
      const sent = window.__memdaSent.at(-1);
      return !!(sent && typeof sent.clientMessageId === 'string' && sent.clientMessageId.startsWith('umsg-'));
    })).toBe(true);

    // …and the optimistic user bubble was stamped with that same id.
    const match = await page.evaluate((id) => {
      const sent = window.__memdaSent.at(-1);
      const ws = window._ctmState.sessions.get(id).memdaState;
      const last = ws.messages[ws.messages.length - 1];
      return !!(last && last.role === 'user' && last.content === 'a direct prompt' && last.uuid === sent.clientMessageId);
    }, sessionId);
    expect(match).toBe(true);
  });

  // Phase B (assistant side): the memda-response echo carries the durable assistant
  // uuid, so the live bubble shares the jsonl record's identity — a reload dedups it
  // by id and the durable-tree pager can engage once the settled turn has uuids.
  test('memda-response stamps the durable assistant uuid on the live bubble', async ({ page }) => {
    const sessionId = 'memda-resp-id';
    await mountSyntheticMemdaSession(page, sessionId);
    // The saved-branch snapshot load re-projects the tree when it lands; let it settle first so the
    // live row below is not dropped by a projection that predates it.
    await page.waitForFunction((id) => window._ctmState.sessions.get(id).memdaState._branchHistoryLoaded === true, sessionId);
    await page.evaluate((id) => {
      window.MemdaSession.handleResponse({ id, content: 'the answer', model: 'fake-model', messageUuid: 'a-uuid-1', timestamp: Date.now() });
    }, sessionId);
    const stamped = await page.evaluate((id) => {
      const ws = window._ctmState.sessions.get(id).memdaState;
      const last = ws.messages[ws.messages.length - 1];
      return !!(last && last.role === 'assistant' && last.content === 'the answer' && last.uuid === 'a-uuid-1');
    }, sessionId);
    expect(stamped).toBe(true);
  });

  // Real jsonl shape: assistant records parent to TOOL-PART uuids,
  // not the user message. The tree must bridge those dangling edges to the linear
  // predecessor so an edit-resend still hides the old branch behind the pager instead of
  // rendering it as a duplicate.
  test('tree mode hides the old branch even when assistants parent to tool parts', async ({ page }) => {
    const sessionId = 'memda-tree-toolparts';
    await mountTreeMemdaSession(page, sessionId, [
      { role: 'user', content: 'ASK-ONE', uuid: 't1', parentUuid: null, timestamp: 1 },
      { role: 'assistant', content: 'ANSWER-ONE', uuid: 't2', parentUuid: 'toolpartX', timestamp: 2 },
      { role: 'user', content: 'ASK-TWO-OLD', uuid: 't3', parentUuid: 't2', timestamp: 3 },
      { role: 'assistant', content: 'ANSWER-TWO-OLD', uuid: 't4', parentUuid: 'toolpartY', timestamp: 4 },
      { role: 'user', content: 'ASK-TWO-NEW', uuid: 't3b', parentUuid: 't2', timestamp: 5 },
      { role: 'assistant', content: 'ANSWER-TWO-NEW', uuid: 't4b', parentUuid: 'toolpartZ', timestamp: 6 },
    ]);

    // Active path = t1, t2, t3b, t4b — the old t3/t4 are hidden behind the pager.
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('ASK-TWO-NEW');
    await expect(page.locator(`#memda-messages-${sessionId}`)).not.toContainText('ASK-TWO-OLD');
    await expect(page.locator(`#memda-messages-${sessionId}`)).not.toContainText('ANSWER-TWO-OLD');
    await expect(page.locator(`#memda-messages-${sessionId} .memda-msg[data-memda-role="user"]`)).toHaveCount(2);
    await expect(page.locator(`#memda-messages-${sessionId} .memda-branch-label`)).toHaveText('2/2');

    // Page back reveals the old sub-thread.
    await page.locator(`#memda-messages-${sessionId} .memda-branch-nav`).getByLabel('Previous prompt version').click();
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('ASK-TWO-OLD');
    await expect(page.locator(`#memda-messages-${sessionId}`)).not.toContainText('ASK-TWO-NEW');
    await expect(page.locator(`#memda-messages-${sessionId} .memda-branch-label`)).toHaveText('1/2');
  });

  // Robust engagement: a single stray durable row WITHOUT a uuid (a live/system
  // activity record the server didn't stamp) used to flip the all-or-nothing uuid gate
  // and disable the pager for the WHOLE session — so an edit-resend fell back to a
  // linear append (the duplicate bug). The tree must now engage from the uuid'd rows
  // and keep the stray row in place, so editing still grafts a live < 2/2 > sibling.
  test('edit still branches to < 2/2 > live when a durable row lacks a uuid (graceful degradation)', async ({ page }) => {
    const sessionId = 'memda-branch-degrade';
    await mountTreeMemdaSession(page, sessionId, [
      { role: 'user', content: 'DEG-ONE-P', uuid: 'u1', parentUuid: null, timestamp: 1 },
      { role: 'assistant', content: 'DEG-ONE-A', uuid: 'a1', parentUuid: 'u1', timestamp: 2 },
      { role: 'user', content: 'DEG-TWO-P', uuid: 'u2', parentUuid: 'a1', timestamp: 3 },
      // A stray row WITHOUT a provider uuid interleaved into the thread (the server missed it).
      // It still carries a transport row identity: a history page whose rows lack every stable
      // identity is rejected whole (stable_identity_missing), so this is the degraded row shape.
      { role: 'assistant', content: 'DEG-ACTIVITY', historyRowUuid: `${sessionId}:deg-activity`, timestamp: 3 },
      { role: 'assistant', content: 'DEG-TWO-A', uuid: 'a2', parentUuid: 'u2', timestamp: 4 },
    ]);

    const stray = await page.evaluate(({ id, historyRowUuid }) => window._ctmState.sessions.get(id).memdaState.messages
      .find((message) => message.historyRowUuid === historyRowUuid), {
      id: sessionId,
      historyRowUuid: `${sessionId}:deg-activity`,
    });
    expect(stray).toBeTruthy();
    expect(stray.uuid).toBeUndefined();

    // The stray row is preserved in the view (not dropped) and the pager is engaged.
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('DEG-ACTIVITY');
    await expect(page.locator(`#memda-messages-${sessionId} .memda-msg[data-memda-role="user"]`)).toHaveCount(2);

    // Edit the SECOND prompt → a live optimistic sibling, pager 2/2, old branch hidden.
    const secondUser = page.locator(`#memda-messages-${sessionId} .memda-msg[data-memda-role="user"]`).nth(1);
    await secondUser.hover();
    await secondUser.getByLabel('Edit and resend prompt').click();
    await page.locator(`#memda-session-${sessionId} .memda-edit-input`).fill('DEG-TWO-EDIT');
    await page.locator(`#memda-session-${sessionId} .memda-edit-actions`).getByText('Send').click();

    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('DEG-TWO-EDIT');
    await expect(page.locator(`#memda-messages-${sessionId}`)).not.toContainText('DEG-TWO-P');
    await expect(page.locator(`#memda-messages-${sessionId} .memda-branch-label`).first()).toHaveText('2/2');

    const sent = await page.evaluate(() => window.__memdaSent.at(-1));
    expect(sent.branchEdit).toBe(true);
    expect(sent.parentUuid).toBe('a1'); // edited node u2's parent = a1 (its sibling anchor)
  });

  test('legacy timestamp-zero runtime errors stay in collapsed diagnostics', async ({ page }) => {
    const sessionId = 'memda-history-diagnostics';
    await mountTreeMemdaSession(page, sessionId, [
      { role: 'system', content: 'Memda runtime: legacy failure', uuid: 'diag-1', timestamp: 0, runtimeDiagnostic: { severity: 'error' } },
      { role: 'user', content: 'VISIBLE-PROMPT', uuid: 'u1', parentUuid: null, timestamp: Date.now() },
    ]);

    // Web is the default surface. Legacy diagnostics stay inline and collapsed.
    const diagnostics = page.locator(`#memda-messages-${sessionId} .memda-history-diagnostics`);
    await expect(diagnostics).toHaveCount(1);
    await expect(diagnostics.locator('summary')).toHaveText('1 legacy runtime diagnostic');
    await expect(diagnostics).not.toHaveAttribute('open', '');
    await expect(page.locator(`#memda-messages-${sessionId}`)).toContainText('VISIBLE-PROMPT');
  });
});

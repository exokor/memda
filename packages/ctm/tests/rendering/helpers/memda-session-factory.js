'use strict';

// The Memda render specs' shared session factory. Extracted from
// memda-session-real-message.spec.js, which is size-frozen, when the activity
// panel's own spec (memda-session-activity-panel.spec.js) needed the same
// create-and-wait-for-history sequence: a spec file cannot require another spec
// file without registering its tests a second time, so the shared piece lives
// here instead of in either spec.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TIER_FILE_TIMEOUT_MS } = require('../../../../../tools/lib-test-env.js');

// The session cwd every default-created session in the Memda render specs runs
// in, so an expectation on the upstream payload and the create call can never
// drift apart.
const SESSION_CWD = path.join(os.tmpdir(), 'memda-real-message-ui');

async function createMemdaSession(page, options = {}) {
  const cwd = options.cwd || SESSION_CWD;
  fs.mkdirSync(cwd, { recursive: true });
  const created = await page.evaluate(async ({ cwd, createTimeoutMs }) => {
    const state = window._ctmState;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        state.ws.removeEventListener('message', onMessage);
        reject(new Error('Memda create timeout'));
      }, createTimeoutMs);

      function onMessage(ev) {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'created' && msg.sessionType === 'memda') {
            clearTimeout(timeout);
            state.ws.removeEventListener('message', onMessage);
            resolve({ id: msg.id, model: msg.model_id, provider: msg.model_provider });
          }
        } catch (err) {
          clearTimeout(timeout);
          state.ws.removeEventListener('message', onMessage);
          reject(err);
        }
      }

      state.ws.addEventListener('message', onMessage);
      state.ws.send(JSON.stringify({
        type: 'create',
        cmd: 'memda',
        agentType: 'memda',
        cwd,
        label: 'Memda Real Message',
        model_id: 'fake-realistic-model',
        model_provider: 'fake',
        cols: 120,
        rows: 30,
      }));
    });
  }, { cwd, createTimeoutMs: TIER_FILE_TIMEOUT_MS.e2e });
  await page.waitForFunction((id) => {
    const state = window._ctmState;
    const root = document.querySelector(`#memda-session-${id}`);
    return state && state.activeTab === id && root && root.classList.contains('active') && root.querySelector('.memda-input');
  }, created.id);
  // A `memda-history` reply in replace mode is authoritative: handleHistory clears ws.messages /
  // _currentAssistant and re-renders the Web surface, so a synthetic turn a test injected before it
  // is wiped (witness stack renderSession <- handleHistory <- callMemda removed `.memda-turn
  // latest-prompt-turn`). Every test therefore starts from a loaded history. The replace that
  // actually recurred ("reasoning contract ignores empty progress events", 9 in 14 days) was a
  // second one: the jsonl watcher's memda-file-new import pushed conversation-updated
  // (projectionChanged, 0 rows) ~1.2 s after creation and the client force-refetched an empty
  // page; handleConversationUpdated now ignores a projection change over a store that is empty on
  // both sides (measured with a Playwright WS frame probe, 3/3 file runs).
  await page.waitForFunction((id) => {
    const session = window._ctmState.sessions.get(id);
    return !!session && session._memdaHistoryLoaded === true;
  }, created.id);
  return created;
}

module.exports = { SESSION_CWD, createMemdaSession };

'use strict';
const S = require('../state');
const assert = require('node:assert/strict');



S.describe('model-change for a non-Memda session is refused', () => {
  const memdaControl = require('../../../lib/ws/memda-control');

  function run(session, msg) {
    const sent = [];
    const persisted = [];
    memdaControl.configure({ _persistMemdaSessionModelPreference: async (s, m) => { persisted.push([s.id, m]); } });
    const ctx = { getSession: (id) => (id === session.id ? session : null), ws: { readyState: 1 }, send: (raw) => sent.push(JSON.parse(raw)) };
    return memdaControl.handleModelChange(ctx, { id: session.id, ...msg }).then(() => ({ sent, persisted }));
  }

  S.test('Claude / Codex / shell tabs get an error toast pointing at the lead-model route; no PTY write, no startup task', async () => {
    for (const session of [
      { id: 'a', type: 'pty', cmd: 'claude', ptyProcess: { write() { throw new Error('PTY written'); } } },
      { id: 'b', type: 'pty', cmd: 'codex', ptyProcess: { write() { throw new Error('PTY written'); } } },
      { id: 'c', type: 'pty', cmd: '/bin/zsh' },
    ]) {
      const { sent, persisted } = await run(session, { model_id: 'claude-sonnet-5-2', model_name: 'claude-sonnet-5-2' });
      assert.equal(sent.length, 1, session.cmd);
      assert.equal(sent[0].type, 'toast');
      assert.equal(sent[0].level, 'error');
      assert.match(sent[0].message, /POST \/api\/sessions\/:id\/lead-model/);
      assert.deepEqual(persisted, []);
      assert.equal(session.model_id, undefined, 'the dead "next session" preference is no longer recorded');
    }
  });

  S.test('the Memda branch is unchanged: a model field persists the preference, no refusal toast', async () => {
    const { sent, persisted } = await run({ id: 'w', type: 'memda', cmd: 'memda' }, { model_id: 'claude-sonnet-5-2', source: 'ui' });
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0][0], 'w');
    assert.equal(persisted[0][1].pinned, true);
    // The shared picker's per-request verdict is the only frame: no refusal toast.
    assert.deepEqual(sent, [{ type: 'model-change-result', id: 'w', client_request_id: null, ok: true }]);
    const noField = await run({ id: 'w2', type: 'memda', cmd: 'memda' }, {});
    assert.deepEqual(noField.sent, []);
    assert.deepEqual(noField.persisted, []);
  });
});
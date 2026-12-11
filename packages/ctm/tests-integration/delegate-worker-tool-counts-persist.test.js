'use strict';
// @test-inputs: ../lib/session-create/delegate-worker.js ../lib/session-create/worker-observability.js ../lib/session-create/delegate-worker/

// Worker tool counts must survive the LIVE session object. `retireNow` builds the terminal
// runtime snapshot that `markWorkerTerminal` persists into worker_sessions.runtime_json; it
// already carried turns/contextTokens/peakContextTokens/compactions/providerThreadId. Tool
// counts (toolCounts/readToolCalls/bashCalls/writerActions) were live-observer-only, so a
// status read AFTER the session object is gone (Codex workers after `exited`, any worker after
// a CTM restart) reported `tool_counts: null` and Memda's grader recorded "no tools were
// recorded" for Codex workers. Same makeDeps/fake-db idiom as
// tests/delegate-worker-status-truth.test.js and tests/worker-retention.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const delegateWorker = require('../lib/session-create/delegate-worker');

async function withTempDataDir(fn) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-toolcounts-'));
  try {
    return await fn(dataDir);
  } finally {
    await delegateWorker._terminalJournalSettled(); // markWorkerTerminal journals fire-and-forget
    delegateWorker._resetRetentionTimersForTest(); // retireWorkerLater arms a timer
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

// A tiny in-memory stand-in for the worker_sessions surface (insertWorkerSession/
// getWorkerSession/updateWorkerSession/listLiveWorkerSessions) -- never the real sqlite file.
function makeFakeDb() {
  const rows = new Map();
  return {
    rows,
    getAgentSessionByCtmId() { return null; },
    insertWorkerSession(row) {
      rows.set(row.ctm_session_id, {
        ctm_session_id: row.ctm_session_id,
        parent_ctm_session_id: row.parent_ctm_session_id || '',
        agent: row.agent || 'codex',
        route_alias: row.route_alias || '',
        model: row.model || '',
        report_path: row.report_path || '',
        created_at: row.created_at || new Date().toISOString(),
        launch_json: row.launch_json || '', runtime_json: row.runtime_json || '', generation: row.generation || 1,
        terminal_at: '', terminal_status: '', failure_json: '',
        consumed_at: '', acknowledged_at: '', hidden_at: '', hide_at: '',
      });
    },
    getWorkerSession(id) {
      return rows.has(id) ? { ...rows.get(id) } : null;
    },
    updateWorkerSession(id, patch) {
      const row = rows.get(id);
      if (!row) return false;
      Object.assign(row, patch);
      return true;
    },
    listLiveWorkerSessions() {
      return Array.from(rows.values()).filter((r) => !r.hidden_at).map((r) => ({ ...r }));
    },
  };
}

// Non-proxied recipe (no `requestPolicy`), so retireAfterStopRecord takes the synchronous
// `run()` path -- the terminal stamp lands before retireWorkerOnExit returns.
function makeRows(dataDir, id) {
  return {
    ctm_session_id: id, generation: 1, agent: 'codex', route_alias: 'glm-route', model: 'glm-model',
    parent_ctm_session_id: '',
    report_path: path.join(dataDir, 'worker-reports', `${id}.md`),
    launch_json: JSON.stringify({ cwd: dataDir, agent: 'codex', harness: 'codex-cli', workerProfile: 'implementation', route: 'glm-route', model: 'glm-model' }),
    runtime_json: '{}',
  };
}

function makeDeps({ dataDir, db, sessions }) {
  return {
    getDataDir: () => dataDir,
    getSession: (id) => sessions.get(id) || null,
    dbModule: db,
    findProjectConfig: () => null, // -> AUTO_CLEAR_AFTER_MS
  };
}

test('worker tool counts survive removal of the live session (observer-backed terminal stamp)', async () => {
  await withTempDataDir(async (dataDir) => {
    const id = crypto.randomUUID();
    const db = makeFakeDb();
    db.insertWorkerSession(makeRows(dataDir, id));
    const session = {
      id, agentRole: 'worker', _exitCode: 0,
      // A codex worker's observer is gone once the session object is torn down; the counts
      // below are the ones the terminal snapshot must persist.
      _workerTurnCounter: {
        count: 4, lastActivityAt: 10, throttledAt: 0, terminal: null,
        contextTokens: 500, peakContextTokens: 700, compactions: [], finalText: '', providerThreadId: 'th-1',
        toolCounts: { command_execution: 3, file_change: 1 }, readToolCalls: 2, bashCalls: 3, writerActions: 1,
      },
    };
    const sessions = new Map([[id, session]]);
    delegateWorker.configure(makeDeps({ dataDir, db, sessions }));

    delegateWorker.retireWorkerOnExit(session);
    const stamped = db.getWorkerSession(id);
    assert.equal(stamped.terminal_status, 'exited', 'the exit path stamped a terminal status');
    assert.deepEqual(JSON.parse(stamped.runtime_json).toolCounts, { command_execution: 3, file_change: 1 });

    sessions.delete(id); // the session object is gone (Codex exit / CTM restart)
    const status = delegateWorker.getWorkerStatus(id);
    assert.equal(status.status, 'exited');
    assert.deepEqual(status.tool_counts, { command_execution: 3, file_change: 1 });
    assert.equal(status.read_tool_calls, 2);
    assert.equal(status.bash_calls, 3);
    assert.equal(status.write_tool_calls, 1);
    assert.equal(status.turns, 4);
  });
});

test('a worker with no observer and no persisted tool fields still reports tool_counts null', async () => {
  await withTempDataDir(async (dataDir) => {
    const id = crypto.randomUUID();
    const db = makeFakeDb();
    db.insertWorkerSession(makeRows(dataDir, id));
    const session = { id, agentRole: 'worker', _exitCode: 0 };
    const sessions = new Map([[id, session]]);
    delegateWorker.configure(makeDeps({ dataDir, db, sessions }));

    delegateWorker.retireWorkerOnExit(session);
    const stamped = db.getWorkerSession(id);
    assert.equal(stamped.terminal_status, 'exited');
    assert.equal(JSON.parse(stamped.runtime_json).toolCounts, null);

    sessions.delete(id);
    const status = delegateWorker.getWorkerStatus(id);
    assert.equal(status.status, 'exited');
    assert.equal(status.tool_counts, null);
    assert.equal(status.write_tool_calls, 0);
    assert.equal(status.read_tool_calls, null);
    assert.equal(status.bash_calls, null);
  });
});

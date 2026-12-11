'use strict';
// @test-inputs: ../lib/session-create/delegate-worker.js ../lib/session-create/worker-observability.js ../lib/session-create/delegate-worker/

// The worker's touched-file set must be PERSISTED at
// terminal (worker_sessions.runtime_json.touched_paths) and readable from the durable row alone.
// The live observer dies with the session object (Codex `exited`, any CTM restart), so the
// `redone` detector cannot read the worker's diff from memory: it reads touched_paths off the
// worker row through getWorkerStatus. Same makeDeps/fake-db idiom as
// tests-integration/delegate-worker-tool-counts-persist.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const delegateWorker = require('../lib/session-create/delegate-worker');

async function withTempDataDir(fn) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-touched-'));
  try {
    return await fn(dataDir);
  } finally {
    await delegateWorker._terminalJournalSettled(); // markWorkerTerminal journals fire-and-forget
    delegateWorker._resetRetentionTimersForTest(); // retireWorkerLater arms a timer
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

// A tiny in-memory stand-in for the worker_sessions surface -- never the real sqlite file.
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

function makeRows(dataDir, id, cwd) {
  return {
    ctm_session_id: id, generation: 1, agent: 'codex', route_alias: 'glm-route', model: 'glm-model',
    parent_ctm_session_id: '',
    report_path: path.join(dataDir, 'worker-reports', `${id}.md`),
    launch_json: JSON.stringify({ cwd, agent: 'codex', harness: 'codex-cli', workerProfile: 'implementation', route: 'glm-route', model: 'glm-model' }),
    runtime_json: '{}',
  };
}

// Non-proxied recipe (no requestPolicy), so retireAfterStopRecord takes the synchronous run()
// path; `captureWorkerProgress` is injected so the terminal audit never shells out to git.
function makeDeps({ dataDir, db, sessions, changedPaths = [] }) {
  return {
    getDataDir: () => dataDir,
    getSession: (id) => sessions.get(id) || null,
    dbModule: db,
    findProjectConfig: () => null, // -> AUTO_CLEAR_AFTER_MS
    captureWorkerProgress: async () => ({
      scope: 'workspace', atMs: Date.now(),
      filesChanged: changedPaths.length, linesAdded: 1, linesRemoved: 0, untrackedFiles: 0,
      fingerprint: 'fp-1', partial: false, error: null,
      changedPaths, changedPathsTruncated: false,
    }),
  };
}

// The shared condition wait (tools/wait-for.js): the tier hang guard is the only deadline.
const { waitFor } = require('../../../tools/wait-for');

const runtimeOf = (db, id) => JSON.parse(db.getWorkerSession(id).runtime_json || '{}');

test('a terminal worker persists its touched paths (relative, sorted, de-duplicated, outside-cwd dropped)', async () => {
  await withTempDataDir(async (dataDir) => {
    const id = crypto.randomUUID();
    const cwd = path.join(dataDir, 'repo');
    fs.mkdirSync(cwd, { recursive: true });
    const db = makeFakeDb();
    db.insertWorkerSession(makeRows(dataDir, id, cwd));
    const session = { id, agentRole: 'worker', _exitCode: 0 };
    const sessions = new Map([[id, session]]);
    delegateWorker.configure(makeDeps({
      dataDir, db, sessions,
      // The audit capture is async (fires from publishWorkerEvent's terminal branch), so the
      // paths used must be the ones the real worker-progress.js normalizer produces: entries
      // relative to cwd, plus one entry that escapes it.
      changedPaths: ['src/b.js', 'src/a.js', 'src/a.js', '../outside.js'],
    }));

    delegateWorker.retireWorkerOnExit(session);
    const stamped = db.getWorkerSession(id);
    assert.equal(stamped.terminal_status, 'exited', 'the exit path stamped a terminal status');
    assert.equal(await waitFor(() => Array.isArray(runtimeOf(db, id).touched_paths)), true,
      'the terminal audit persisted runtime_json.touched_paths');
    assert.deepEqual(runtimeOf(db, id).touched_paths, ['src/a.js', 'src/b.js']);
    await delegateWorker._terminalJournalSettled();

    sessions.delete(id); // the session object is gone (Codex exit / CTM restart)
    const status = delegateWorker.getWorkerStatus(id);
    assert.equal(status.status, 'exited');
    assert.deepEqual(status.touched_paths, ['src/a.js', 'src/b.js']);
    assert.equal(status.touched_paths_n, 2);
  });
});

test('an empty touch set is persisted as an empty array, not omitted (a real answer)', async () => {
  await withTempDataDir(async (dataDir) => {
    const id = crypto.randomUUID();
    const cwd = path.join(dataDir, 'repo');
    fs.mkdirSync(cwd, { recursive: true });
    const db = makeFakeDb();
    db.insertWorkerSession(makeRows(dataDir, id, cwd));
    const session = { id, agentRole: 'worker', _exitCode: 0 };
    const sessions = new Map([[id, session]]);
    delegateWorker.configure(makeDeps({ dataDir, db, sessions, changedPaths: [] }));

    delegateWorker.retireWorkerOnExit(session);
    await delegateWorker._terminalJournalSettled();
    assert.equal(await waitFor(() => Array.isArray(runtimeOf(db, id).touched_paths)), true,
      'the terminal audit persisted runtime_json.touched_paths');
    assert.deepEqual(runtimeOf(db, id).touched_paths, []);

    sessions.delete(id);
    const status = delegateWorker.getWorkerStatus(id);
    assert.deepEqual(status.touched_paths, []);
    assert.equal(status.touched_paths_n, 0);
  });
});

test('a worker with no cwd leaves touched_paths absent (unmeasurable) and reports null', async () => {
  await withTempDataDir(async (dataDir) => {
    const id = crypto.randomUUID();
    const db = makeFakeDb();
    db.insertWorkerSession(makeRows(dataDir, id, ''));
    const session = { id, agentRole: 'worker', _exitCode: 0 };
    const sessions = new Map([[id, session]]);
    delegateWorker.configure(makeDeps({ dataDir, db, sessions, changedPaths: ['src/a.js'] }));

    delegateWorker.retireWorkerOnExit(session);
    await delegateWorker._terminalJournalSettled();
    assert.equal('touched_paths' in runtimeOf(db, id), false,
      'no cwd means no touch set was captured, so the key stays absent');

    sessions.delete(id);
    const status = delegateWorker.getWorkerStatus(id);
    assert.equal(status.touched_paths, null);
    assert.equal(status.touched_paths_n, null);
  });
});

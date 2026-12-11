'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const db = require('../db');
const agentSessionKernel = require('../lib/agent-session-kernel');
const runtimeWork = require('../lib/runtime-work-recorder');
const tempDb = require('../tests/helpers/temp-db');

function initTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-runtime-work-'));
  tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: db });
  agentSessionKernel.resetSequenceCache();
  return dir;
}

function closeTempDb(dir) {
  try { db.closeDb(); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

test('Memda runtime work snapshot records a bounded authoritative work.updated event', () => {
  const dir = initTempDb();
  try {
    const tasks = Array.from({ length: 120 }, (_, index) => ({
      taskId: `task-${index}`,
      label: index === 0 ? `Inspect ${'private detail '.repeat(30)}` : `Task ${index}`,
      status: index === 0 ? 'running' : 'queued',
      inputPreview: `/private/input-${index}`,
      metadata: { command: `cat /private/file-${index}` },
    }));
    const event = runtimeWork.recordRuntimeWorkUpdated(db, {
      ctmSessionId: 'memda-work-session',
      agentSessionId: 'memda-agent-session',
      timestamp: 1234,
      state: { updatedAt: 1234, tasks },
    });

    assert.equal(event.type, 'work.updated');
    assert.equal(event.fidelity, 'native');
    assert.equal(event.data.authoritative, true);
    assert.equal(event.data.items.length, 100);
    assert.ok(event.data.items[0].label.length <= 240);
    assert.equal(event.data.items[0].status, 'in_progress');
    assert.equal(event.data.current, event.data.items[0].label);
    assert.equal(event.data.itemCount, 120);
    assert.equal(event.data.hasMore, true);
    assert.doesNotMatch(JSON.stringify(event), /\/private\//);

    const replay = agentSessionKernel.replayCanonicalEvents(db, 'memda-work-session');
    assert.deepEqual(replay.events, [], 'work labels and task state remain live-only');
  } finally {
    closeTempDb(dir);
  }
});

test('Memda work recording deduplicates identical state and advances on state change', () => {
  const dir = initTempDb();
  try {
    const base = {
      ctmSessionId: 'memda-work-dedup',
      state: { tasks: [{ taskId: 'task-1', label: 'Implement', status: 'running' }] },
    };
    const first = runtimeWork.recordRuntimeWorkUpdated(db, { ...base, timestamp: 100 });
    const duplicate = runtimeWork.recordRuntimeWorkUpdated(db, { ...base, timestamp: 200 });
    const completed = runtimeWork.recordRuntimeWorkUpdated(db, {
      ...base, timestamp: 300,
      state: { tasks: [{ taskId: 'task-1', label: 'Implement', status: 'completed' }] },
    });

    assert.equal(duplicate.id, first.id);
    assert.equal(duplicate.seq, first.seq);
    assert.equal(completed.seq, first.seq + 1);
    assert.deepEqual([first, completed].map((event) => event.data.items[0].status), ['in_progress', 'completed']);
    assert.deepEqual(agentSessionKernel.replayCanonicalEvents(db, 'memda-work-dedup').events, []);
  } finally {
    closeTempDb(dir);
  }
});

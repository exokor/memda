'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const db = require('../db');
const agentSessionKernel = require('../lib/agent-session-kernel');
const runtimeQueue = require('../lib/runtime-queue-recorder');
const tempDb = require('../tests/helpers/temp-db');

function initTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-runtime-queue-'));
  tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: db });
  agentSessionKernel.resetSequenceCache();
  return dir;
}

function closeTempDb(dir) {
  try { db.closeDb(); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

test('runtime queue recorder emits an authoritative bounded queue.updated event', () => {
  const dir = initTempDb();
  try {
    const items = Array.from({ length: 130 }, (_, index) => ({
      id: `item-${index}`,
      type: 'prompt',
      title: index === 0 ? '' : `Item ${index}`,
      text: index === 0 ? `First ${'secret body '.repeat(100)}` : `Full prompt ${index}`,
      images: [{ path: `/private/image-${index}.png` }],
      status: index === 0 ? 'sending' : 'pending',
    }));
    const event = runtimeQueue.recordRuntimeQueueUpdated(db, {
      ctmSessionId: 'queue-session-1',
      adapter: 'codex',
      state: {
        mode: 'auto',
        status: 'running',
        currentIndex: 0,
        revision: 7,
        updatedAt: 1234,
        items,
        waitingCode: 'agent_busy',
        waitingReason: 'Waiting for the active turn',
      },
    });

    assert.equal(event.type, 'queue.updated');
    assert.equal(event.source, 'ctm-control');
    assert.equal(event.fidelity, 'runtime');
    assert.equal(event.data.authoritative, true);
    assert.equal(event.data.revision, 7);
    assert.equal(event.data.itemCount, 130);
    assert.equal(event.data.items.length, 100);
    assert.equal(event.data.hasMore, true);
    assert.equal(event.data.items[0].id, 'item-0');
    assert.equal(event.data.items[0].type, 'prompt');
    assert.equal(event.data.items[0].status, 'sending');
    assert.equal(event.data.items[0].imageCount, 1);
    assert.match(event.data.items[0].label, /^First secret body/);
    assert.ok(event.data.items[0].label.length <= 180);
    assert.equal(JSON.stringify(event).includes('/private/image-0.png'), false);
    assert.equal(Object.hasOwn(event.data.items[0], 'text'), false);

    const replay = agentSessionKernel.replayCanonicalEvents(db, 'queue-session-1');
    assert.deepEqual(replay.events, [], 'queue contents remain live-only and are not replayed from SQLite');
  } finally {
    closeTempDb(dir);
  }
});

test('runtime queue recorder is idempotent per queue revision and advances on transition', () => {
  const dir = initTempDb();
  try {
    const base = {
      ctmSessionId: 'queue-session-2',
      adapter: 'claude',
      state: { mode: 'manual', status: 'idle', currentIndex: 0, revision: 1, updatedAt: 100, items: [] },
    };
    const first = runtimeQueue.recordRuntimeQueueUpdated(db, base);
    const duplicate = runtimeQueue.recordRuntimeQueueUpdated(db, { ...base, state: { ...base.state, updatedAt: 101 } });
    const transitioned = runtimeQueue.recordRuntimeQueueUpdated(db, {
      ...base,
      state: { ...base.state, revision: 2, updatedAt: 102, status: 'running' },
    });

    assert.equal(duplicate.id, first.id);
    assert.equal(duplicate.seq, first.seq);
    assert.equal(transitioned.seq, first.seq + 1);
    assert.deepEqual([first.data.status, transitioned.data.status], ['idle', 'running']);
    assert.deepEqual(agentSessionKernel.replayCanonicalEvents(db, 'queue-session-2').events, []);
  } finally {
    closeTempDb(dir);
  }
});

test('bounded queue state preserves the idle no-current-item sentinel', () => {
  const state = runtimeQueue.boundedQueueState({
    currentIndex: -1,
    revision: 0,
    items: [{ id: 'pending-1', text: 'Not active yet', status: 'pending' }],
  });
  assert.equal(state.currentIndex, -1);
  assert.equal(state.current, null);
});

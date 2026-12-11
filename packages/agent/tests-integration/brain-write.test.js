'use strict';
// brainWrite is the single seam a loop uses to write to the
// brain regardless of whether this process holds the brain open read-write
// (direct call) or read-only (routed through the brain owner). See
// packages/agent/loops/ingest.js for the pre-existing pattern this generalizes, and
// packages/agent/lib/parent-brain-owner-client.js's brainCall() for the owner-side
// transport this uses when read-only.
//
// Review fix: brainWrite computes canWrite() itself from
// `brain.isDbOpen() && !brain.getDb().readonly` — better-sqlite3's own
// `.readonly` flag on the Database instance — instead of a new brain.js
// export. These tests simulate "read-only" by wrapping brain.getDb() in a
// Proxy that reports `.readonly === true` while delegating every other
// property to the real (still writable) test fixture — no brain.js edits.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');

const brain = require('../brain');
const parentBrainOwner = require('../lib/parent-brain-owner-client');
const { brainWrite } = require('../loops/brain-write');

function stubReadonly() {
  const originalGetDb = brain.getDb;
  brain.getDb = (...args) => {
    const real = originalGetDb.apply(brain, args);
    return new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'readonly') return true;
        return Reflect.get(target, prop, target);
      },
    });
  };
  return () => { brain.getDb = originalGetDb; };
}

describe('brainWrite', () => {
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-brain-write-test-'));
    brain.initDb(path.join(tmpDir, 'test.db'));
    brain.setOwner('name', 'BrainWriteTestOwner');
  });

  after(() => {
    brain.closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('(a) RW brain: writes directly, never touches the owner client', async () => {
    assert.equal(brain.isDbOpen(), true);
    assert.equal(brain.getDb().readonly, false, 'test brain should be open read-write');
    let ownerCalled = false;
    const originalBrainCall = parentBrainOwner.brainCall;
    parentBrainOwner.brainCall = async () => { ownerCalled = true; throw new Error('owner client must not be called when RW'); };
    try {
      const result = await brainWrite('setKv', 'brain-write-test-a', 'direct-value');
      assert.equal(ownerCalled, false);
      // setKv returns whatever brain.setKv returns (undefined) — the real
      // signal is that the value actually landed via the direct path.
      assert.equal(brain.getKv('brain-write-test-a'), 'direct-value');
      assert.equal(result, undefined);
    } finally {
      parentBrainOwner.brainCall = originalBrainCall;
    }
  });

  it('(b) read-only brain + stubbed owner: routes through brainCall(method, args) and returns its result', async () => {
    const restoreReadonly = stubReadonly();
    const originalIsAvailable = parentBrainOwner.isAvailable;
    const originalBrainCall = parentBrainOwner.brainCall;
    const calls = [];
    parentBrainOwner.isAvailable = () => true;
    parentBrainOwner.brainCall = async (method, args) => {
      calls.push({ method, args });
      return { routed: true, method, args };
    };
    try {
      const result = await brainWrite('setKv', 'brain-write-test-b', 'routed-value');
      assert.equal(calls.length, 1);
      assert.equal(calls[0].method, 'setKv');
      assert.deepEqual(calls[0].args, ['brain-write-test-b', 'routed-value']);
      assert.deepEqual(result, { routed: true, method: 'setKv', args: ['brain-write-test-b', 'routed-value'] });
    } finally {
      restoreReadonly();
      parentBrainOwner.isAvailable = originalIsAvailable;
      parentBrainOwner.brainCall = originalBrainCall;
    }
  });

  it('(b2) read-only brain: a custom (non-brain.js) method routes through brainCall too', async () => {
    const restoreReadonly = stubReadonly();
    const originalIsAvailable = parentBrainOwner.isAvailable;
    const originalBrainCall = parentBrainOwner.brainCall;
    const calls = [];
    parentBrainOwner.isAvailable = () => true;
    parentBrainOwner.brainCall = async (method, args) => {
      calls.push({ method, args });
      return { ok: true };
    };
    try {
      const result = await brainWrite('commitThinkExtraction', { verdicts: [], classifications: [], doneMemoryIds: [] });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].method, 'commitThinkExtraction');
      assert.deepEqual(result, { ok: true });
    } finally {
      restoreReadonly();
      parentBrainOwner.isAvailable = originalIsAvailable;
      parentBrainOwner.brainCall = originalBrainCall;
    }
  });

  it('(c) neither RW nor owner available: throws MEMDA_BRAIN_WRITE_UNAVAILABLE naming the method', async () => {
    const restoreReadonly = stubReadonly();
    const originalIsAvailable = parentBrainOwner.isAvailable;
    parentBrainOwner.isAvailable = () => false;
    try {
      await assert.rejects(
        () => brainWrite('setKv', 'brain-write-test-c', 'unreachable'),
        (err) => {
          assert.equal(err.code, 'MEMDA_BRAIN_WRITE_UNAVAILABLE');
          assert.match(err.message, /setKv/);
          return true;
        },
      );
    } finally {
      restoreReadonly();
      parentBrainOwner.isAvailable = originalIsAvailable;
    }
  });

  it('(d) unknown method: throws TypeError before touching canWrite/owner', async () => {
    await assert.rejects(
      () => brainWrite('thisMethodDoesNotExistOnBrain'),
      (err) => {
        assert.ok(err instanceof TypeError);
        assert.match(err.message, /thisMethodDoesNotExistOnBrain/);
        return true;
      },
    );
  });
});

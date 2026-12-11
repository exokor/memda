'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');

function loadBrainWithShadowSpy(shadowWrites) {
  const brainPath = require.resolve('../brain');
  const oldAllowEmbedded = process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  delete require.cache[brainPath];

  let brainRef = null;
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === '@memda/shared/storage' && parent && parent.filename === brainPath) {
      const actual = originalLoad.apply(this, arguments);
      return {
        ...actual,
        createDirectShadowTap() {
          return {
            recordWrite(name, args) {
              let sqliteValue = undefined;
              if (name === 'setKv' && brainRef && args && args.length > 0) {
                try { sqliteValue = brainRef.getKv(args[0]); } catch { sqliteValue = undefined; }
              }
              shadowWrites.push({ name, args, sqliteValue });
            },
            recordRead() {},
            drain: async () => {},
            close: async () => {},
            replayOutbox: async () => ({ disabled: true }),
          };
        },
      };
    }
    return originalLoad.apply(this, arguments);
  };

  try {
    brainRef = require('../brain');
    return {
      brain: brainRef,
      restore() {
        Module._load = originalLoad;
        if (oldAllowEmbedded === undefined) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
        else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = oldAllowEmbedded;
        delete require.cache[brainPath];
      },
    };
  } catch (err) {
    Module._load = originalLoad;
    if (oldAllowEmbedded === undefined) delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
    else process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = oldAllowEmbedded;
    delete require.cache[brainPath];
    throw err;
  }
}

test('setKv busy fallback records shadow only after deferred SQLite write succeeds', async () => {
  const shadowWrites = [];
  const { brain, restore } = loadBrainWithShadowSpy(shadowWrites);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-setkv-shadow-order-'));

  try {
    brain.initDb(path.join(tempDir, 'brain.db'));
    shadowWrites.length = 0;

    const db = brain.getDb();
    const realPrepare = db.prepare.bind(db);
    let busyThrown = false;
    db.prepare = (sql, ...args) => {
      if (/INSERT INTO kv_store/.test(String(sql)) && !busyThrown) {
        busyThrown = true;
        const err = new Error('SQLite write lock busy (simulated)');
        err.code = 'SQLITE_WRITE_LOCK_BUSY';
        throw err;
      }
      return realPrepare(sql, ...args);
    };

    try {
      assert.doesNotThrow(() => brain.setKv('busy:shadow:key', 'v1'));
      assert.equal(shadowWrites.length, 0, 'shadow write must not happen before deferred SQLite primary succeeds');
    } finally {
      db.prepare = realPrepare;
    }

    // `timeoutMs: 0` is the queue's own disabling value (read at
    // `packages/shared/sqlite-owner-write-queue.js:115,120`), so the drain waits for the
    // queue to go idle with no timer at all instead of racing a 1 s budget
    // against host load. Production's default drain budget is 5000 ms
    // (`:4`) and is unchanged.
    const drained = await brain.drainOwnerWrites({ timeoutMs: 0 });
    assert.equal(drained.ok, true);
    assert.equal(brain.getKv('busy:shadow:key'), 'v1');
    assert.deepEqual(shadowWrites, [{
      name: 'setKv',
      args: ['busy:shadow:key', 'v1'],
      sqliteValue: 'v1',
    }]);
  } finally {
    brain.closeDb({ force: true });
    restore();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

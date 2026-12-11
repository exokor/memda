'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const bf = require('../lib/session-content-backfill');

test('chunked blob backfill API is retired and inert', () => {
  const db = new Database(':memory:');
  try {
    const chunk = bf.backfillSessionContentRowsChunked(db, 'legacy', {
      appendChunk: () => { throw new Error('must not be called'); },
      getRowCount: () => 0,
      maxRowsPerSession: 5,
    });
    assert.deepEqual(chunk, { written: 0, complete: true });

    const sweep = bf.runContentRowsBackfillSweep(db, () => {
      throw new Error('must not be called');
    }, {
      appendChunk: () => { throw new Error('must not be called'); },
      getRowCount: () => 0,
      maxRowsPerSession: 5,
    });
    assert.equal(sweep.retired, true);
    assert.equal(sweep.remaining, 0);
    assert.equal(sweep.rows, 0);
  } finally {
    db.close();
  }
});

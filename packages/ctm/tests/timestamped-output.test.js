'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { installTimestampedOutput } = require('../lib/timestamped-output');

test('timestamped output prefixes each emitted line once', () => {
  const old = process.env.CTM_LOG_TIMESTAMPS;
  delete process.env.CTM_LOG_TIMESTAMPS;
  const writes = [];
  const stream = {
    write(chunk, encoding, cb) {
      writes.push(String(chunk));
      if (typeof encoding === 'function') encoding();
      if (typeof cb === 'function') cb();
      return true;
    },
  };

  try {
    assert.equal(installTimestampedOutput({ streams: [stream] }), true);
    stream.write('alpha\nbeta');
    stream.write('\ngamma\n');

    const out = writes.join('');
    assert.match(out, /^\[\d{4}-\d{2}-\d{2}T[^\]]+\] alpha\n\[\d{4}-\d{2}-\d{2}T[^\]]+\] beta\n\[\d{4}-\d{2}-\d{2}T[^\]]+\] gamma\n$/);
  } finally {
    if (old === undefined) delete process.env.CTM_LOG_TIMESTAMPS;
    else process.env.CTM_LOG_TIMESTAMPS = old;
  }
});

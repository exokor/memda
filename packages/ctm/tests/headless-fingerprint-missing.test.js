'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

function sliceFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `missing ${name}`);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error(`unterminated ${name}`);
}

test('a missing hosted mirror is not promoted into an empty fingerprint sample', async () => {
  const headlessWorker = new EventEmitter();
  headlessWorker.postMessage = (message) => {
    queueMicrotask(() => headlessWorker.emit('message', {
      type: 'fingerprinted',
      sessionId: message.sessionId,
      requestId: message.requestId,
      fp: '',
      cols: 0,
      rows: 0,
      scrollbackLen: 0,
      missing: true,
    }));
  };
  const context = { module: { exports: null }, headlessWorker, setTimeout, clearTimeout, Promise, Math, Date, String };
  vm.createContext(context);
  vm.runInContext(
    `${sliceFunction(server, '_getHeadlessFingerprintUncached')}\n`
      + 'module.exports = _getHeadlessFingerprintUncached;',
    context,
  );

  const result = await context.module.exports('missing-hosted', 120, 30, 100);
  assert.equal(result, null);
});

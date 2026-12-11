'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { getRuntimeProcessInventory } = require('../lib/runtime-process-inventory');

function fakeExecFile(command, args, options, callback) {
  if (command === 'pgrep') {
    // pgrep -fl <pattern>; args[1] is the pattern.
    if (args[1] === 'Memda memda') {
      callback(null, ' 4242  /usr/local/bin/node /Users/example-dev/src/tools/memda/index.js\n');
      return;
    }
    callback(null, '');
    return;
  }
  callback(Object.assign(new Error(`unexpected command: ${command}`), { code: 127 }), '');
}

test('runtime process inventory stays disabled without explicit process flag', async () => {
  let called = false;
  const inventory = await getRuntimeProcessInventory({
    env: { MEMDA_RUNTIME_DIAGNOSTICS: '1' },
    execFile: () => { called = true; },
  });
  assert.equal(inventory.enabled, false);
  assert.equal(called, false);
});

// The bespoke `ps`-based mcp-scan collector and its
// `groups.mcp_scan_processes` bucket were deleted with the bundled mcp-scan
// skill. The daemon and runtime-worker pgrep groups are all that remain.
test('runtime process inventory reports only the daemon and runtime-worker groups', async () => {
  const inventory = await getRuntimeProcessInventory({
    env: {
      MEMDA_RUNTIME_DIAGNOSTICS: '1',
      MEMDA_PROCESS_INVENTORY: '1',
    },
    execFile: fakeExecFile,
  });

  assert.equal(inventory.enabled, true);
  assert.equal(typeof inventory.generated_at, 'string');
  assert.deepEqual(Object.keys(inventory.groups).sort(), ['daemon', 'runtime_worker']);
  assert.equal(inventory.groups.daemon.ok, true);
  assert.deepEqual(inventory.groups.daemon.processes, [
    { pid: 4242, command: '/usr/local/bin/node /Users/example-dev/src/tools/memda/index.js' },
  ]);
  assert.equal(inventory.groups.runtime_worker.ok, true);
  assert.deepEqual(inventory.groups.runtime_worker.processes, []);
  assert.equal('mcp_scan_processes' in inventory.groups, false);
});

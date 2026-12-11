'use strict';

const path = require('node:path');
const { createSessionHostManager } = require('../../lib/session-host-manager');
const { listHostRecords } = require('../../lib/host-registry');
const { waitFor } = require('../../../../tools/wait-for');

process.once('message', async ({ dataDir, lockPath, nativeThreadId, legacy }) => {
  const managers = [false, true].map((duplicate) => createSessionHostManager({
    dataDir, usePool: true, serverBootId: duplicate ? 'duplicate-fixture' : 'original-fixture',
    workerPath: path.join(__dirname, '..', '..', 'workers', 'session-host-process.js'),
    poolPath: duplicate && legacy ? path.join(__dirname, 'recovery-legacy-host.js') : path.join(__dirname, '..', '..', 'workers', 'session-host-pool-process.js'),
    logger: { log() {}, warn() {} },
  }));
  const adapters = [];
  let childPid = 0;
  for (let index = 0; index < managers.length; index++) {
    const duplicate = index === 1;
    const source = duplicate
      ? `const notice = 'This conversation is open in another app\\nClose it there and press R to continue here.\\n'; process.stdout.write(notice); process.stdin.setRawMode(true); process.stdin.on('data', () => process.stdout.write(notice));`
      : `const fs = require('node:fs'); const child = require('node:child_process').spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] }); const fd = fs.openSync(${JSON.stringify(lockPath)}, 'r+'); process.stdout.write('CHILD:' + child.pid + '\\n'); process.stdin.resume();`;
    const adapter = managers[index].createPty({ sessionId: 'target', cmd: process.execPath, args: ['-e', source, '--', 'resume', nativeThreadId], cwd: dataDir, env: process.env, cols: 120, rows: 30 });
    if (!duplicate) adapter.onData((text) => { const match = String(text).match(/CHILD:(\d+)/); if (match) childPid = Number(match[1]); });
    adapters.push(adapter);
    adapters.push(managers[index].createPty({ sessionId: `sibling-${index}`, cmd: process.execPath, args: ['-e', 'process.stdin.resume();'], cwd: dataDir, env: process.env, cols: 120, rows: 30 }));
  }
  await waitFor(() => childPid && adapters.every((adapter) => adapter.started && adapter.pid > 0), { timeoutMs: 30_000, label: 'fixture providers started' });
  const records = await waitFor(async () => { const value = (await listHostRecords(dataDir)).filter((record) => managers.some((manager) => manager.ownsHostId(record.hostId))); return value.length === 2 && value.every((record) => record.sessionIds.length === 2) ? value : false; }, { timeoutMs: 30_000, label: 'fixture registry records' });
  process.send({ type: 'ready', records, childPid, pids: adapters.map((adapter) => adapter.pid) });
  process.once('message', async () => { await Promise.all(managers.map((manager) => manager.terminateAll({ intent: 'restart' }))); process.exit(0); });
});

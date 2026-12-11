'use strict';
// The concurrency-gate driver.
//
// argv: <filePath> <keyPrefix> <iterations> <useLock> <homeDir> <lockDir> [timeoutMs]
//
// timeoutMs (optional): the LOCKED admission deadline. The parent passes its tier
// hang guard so a sibling holding the mutex on a loaded host is never a spurious
// CLIENT_CONFIG_LOCK_UNAVAILABLE; when absent the wrapper default applies.
//
// LOCKED: every read-modify-write runs inside the REAL wrapper's hold, so the
// two sibling processes are serialized by the SQLite mutex itself.
// UNLOCKED: the two siblings interleave deterministically through
// PARENT-CONTROLLED IPC BARRIERS (read -> report -> wait for permission ->
// write), which replaces the old 10 ms race-width sleep: both children have
// provably read the same bytes before either writes, so the lost update is
// deterministic rather than probabilistic.

const fs = require('fs');
const path = require('path');
const { withClientConfigLock } = require(path.join(__dirname, '..', '..', 'lib', 'client-config-lock'));

const [, , filePath, keyPrefix, iterationsArg, useLockArg, homeDir, lockDir, timeoutArg] = process.argv;
const iterations = parseInt(iterationsArg, 10) || 25;
const useLock = useLockArg === '1';
const lockOptions = { homeDir, lockDir };
if (timeoutArg !== undefined) lockOptions.timeoutMs = Number(timeoutArg);

let permission = null;
const permitted = new Promise((resolve) => { permission = resolve; });

function send(payload) {
  if (process.send) process.send(payload);
}

function waitForGo() {
  if (!process.send) return Promise.resolve(); // not forked (no IPC): run immediately
  return new Promise((resolve) => {
    process.once('message', (message) => { if (message && message.type === 'go') resolve(); });
    send({ type: 'ready' });
  });
}

process.on('message', (message) => {
  if (message && message.type === 'write') permission(message.index);
});

function readData() {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return {};
  }
}

function writeData(data) {
  fs.writeFileSync(filePath, JSON.stringify(data));
}

async function unlockedUpsert(key, index) {
  const data = readData();
  // Barrier: both siblings must have read before either is allowed to write.
  send({ type: 'read', index });
  await permitted;
  data[key] = true;
  writeData(data);
}

async function main() {
  await waitForGo();
  for (let i = 0; i < iterations; i += 1) {
    const key = `${keyPrefix}-${i}`;
    if (useLock) {
      await withClientConfigLock(() => {
        const data = readData();
        data[key] = true;
        writeData(data);
      }, lockOptions);
    } else {
      await unlockedUpsert(key, i);
    }
  }
}

main().then(() => process.exit(0)).catch((error) => {
  console.error((error && error.stack) || error);
  process.exit(1);
});

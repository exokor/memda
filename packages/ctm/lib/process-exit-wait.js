'use strict';

function defaultSleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function waitForProcessExit(pid, options = {}) {
  const isAlive = typeof options.isAlive === 'function' ? options.isAlive : () => false;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const sleep = typeof options.sleep === 'function' ? options.sleep : defaultSleep;
  const timeoutMs = Math.max(0, Number(options.timeoutMs) || 0);
  const pollMs = Math.max(1, Number(options.pollMs) || 50);
  const deadline = now() + timeoutMs;
  while (isAlive(pid)) {
    const remaining = deadline - now();
    if (remaining <= 0) return false;
    await sleep(Math.min(pollMs, remaining));
  }
  return true;
}

module.exports = { waitForProcessExit };

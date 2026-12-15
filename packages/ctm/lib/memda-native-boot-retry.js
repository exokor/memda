'use strict';

// The boot-time retry around the Memda native-dependency preflight (lib/memda-native-health.js).

// A preflight that TIMED OUT says nothing about the modules: the child did not finish. Re-run `check`
// after each delay, for that code only, so a busy boot still starts Memda. Resolves null when `aborted()`
// turns true during a wait (the start was cancelled meanwhile).
const BOOT_NATIVE_CHECK_RETRY_DELAYS_MS = Object.freeze([5000, 15000, 30000]);
async function retryNativeCheckTimeouts(check, {
  delaysMs = BOOT_NATIVE_CHECK_RETRY_DELAYS_MS, sleep, aborted = () => false, log = console.warn,
} = {}) {
  let ready = await check();
  for (const delayMs of delaysMs) {
    if (ready.ok || !ready.health || ready.health.code !== 'native_dependency_check_timeout') break;
    log(`[memda] native dependency check timed out (native_dependency_check_timeout); retrying in ${delayMs}ms`);
    await sleep(delayMs);
    if (aborted()) return null;
    ready = await check();
  }
  return ready;
}

module.exports = { BOOT_NATIVE_CHECK_RETRY_DELAYS_MS, retryNativeCheckTimeouts };

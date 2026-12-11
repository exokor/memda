'use strict';

// bootDomainSplitInfra's schema stand-up for the domain-split sibling files
// (core.db, telemetry.db) was fire-and-forget while the db-owner worker
// (server.js's _getCtmDbWorkerClient) could be created concurrently on the
// very first mutation request — racing the stand-up it depends on.
//
// server.js's module top level is a plain CommonJS script, not `async`, so
// the fix can't literally `await` the infra promise before continuing boot
// without restructuring the whole file. Instead this gate makes the ONE
// thing that actually needs the stand-up to have finished — worker
// creation — wait for it: `isOpen()` reports false until the infra promise
// has settled (success OR failure), and _getCtmDbWorkerClient() already has
// an established, safe "return null, caller retries later" contract for
// exactly this kind of transient unavailability (see the comment on
// dbPath-null returns in server.js), so gating on `isOpen()` needs no new
// caller-side handling.
//
// Failure posture is preserved EXACTLY: a bootDomainSplitInfra rejection
// still only warns — it never throws, never blocks boot, and the gate
// still opens (worker creation is allowed) once the rejection is logged.
function createDomainSplitBootGate({ enabled, bootDomainSplitInfra, logger = console, failOpenMs = 15000 }) {
  if (!enabled) {
    // Flag off: nothing to wait for, worker creation was never gated before this.
    return { isOpen: () => true, promise: Promise.resolve() };
  }

  let settled = false;
  let promise;
  // Availability backstop: before this gate the worker came up regardless of the
  // stand-up's fate, so a (never-observed, local-DDL) hang must not convert
  // into a permanent db-worker outage. After failOpenMs the gate opens with
  // a warning even if the promise hasn't settled; the stand-up keeps running.
  const failOpenTimer = setTimeout(() => {
    if (!settled) {
      settled = true;
      logger.warn(`[domain-split-boot] stand-up not settled after ${failOpenMs}ms — opening worker gate (fail-open)`);
    }
  }, failOpenMs);
  if (typeof failOpenTimer.unref === 'function') failOpenTimer.unref();
  try {
    promise = Promise.resolve(bootDomainSplitInfra())
      .then((result) => { logger.log(`[domain-split-boot] ${JSON.stringify(result)}`); })
      .catch((err) => { logger.warn(`[domain-split-boot] failed (non-fatal): ${err && err.message}`); })
      .finally(() => { settled = true; clearTimeout(failOpenTimer); });
  } catch (err) {
    // bootDomainSplitInfra threw synchronously instead of returning a
    // rejected promise — same non-fatal posture as the .catch() above.
    logger.warn(`[domain-split-boot] failed to start (non-fatal): ${err && err.message}`);
    settled = true;
    promise = Promise.resolve();
  }

  return { isOpen: () => settled, promise };
}

module.exports = { createDomainSplitBootGate };

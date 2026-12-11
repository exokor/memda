'use strict';

// The migrator's half of "the legacy checkout is stopped". The cut-over lane
// owns the definition and the stop routine (packages/installer/lib/cutover/checkout-helpers.js `stopCheckout`);
// this lane's quiesce step calls it right after the legacy service stop and BEFORE the down-check and
// the source fingerprints, and refuses to snapshot unless it says `stopped: true`.
//
// Why: stopping the legacy service leaves its checkout's WORKER processes running (the session-host
// pools and the agent's MCP gateway sit in their own systemd scopes, outside the service's cgroup).
// Left running they write into the data home after the fingerprints were taken and keep a port.
//
// Fail closed, the live-writes.js pattern: a missing module, a checkout nobody named, or any reason
// the routine returns is a refusal on a run that changes the system. A `--sandbox` run (the rehearsal)
// never signals anything: it LISTS what a real run would stop (`dryRun`) and records it as evidence.

const SHARED_ROUTINE = '../cutover/checkout-helpers';

// The shared routine, or null when the module is absent (an install without the cut-over code).
function loadStopCheckout(requireImpl = require) {
  try {
    return requireImpl(SHARED_ROUTINE).stopCheckout;
  } catch (err) {
    if (err && err.code === 'MODULE_NOT_FOUND') return null; // HANDLE: refused by the caller (fail closed)
    throw err;
  }
}

// The routine's seams, from the run's options. A caller that injected `portOpen` (tests, the switch's
// sandbox) gets the same reading for "the port is free", so the checkout check and the down-check agree.
function checkoutSeams(checkoutCtx, portOpen) {
  const ctx = { ...(checkoutCtx || {}) };
  if (!ctx.isPortFree && typeof portOpen === 'function') ctx.isPortFree = async (port) => !portOpen(port);
  return ctx;
}

/**
 * Stop the legacy checkout's processes (or, in a sandbox, list them) and say whether the snapshot may go.
 * @param {{ root: string|null, port: number|null, sandbox: boolean, checkoutCtx?: object, portOpen?: function, stopCheckout?: function|null }} options
 * @returns {Promise<{ checkout: object, refusal: string|null }>} `checkout` is recorded on result.quiesce.
 */
async function stopLegacyCheckout({ root, port = null, home = null, sandbox, checkoutCtx, portOpen, stopCheckout = loadStopCheckout() }) {
  if (typeof stopCheckout !== 'function') {
    return {
      checkout: { root, stopped: false, reasons: ['the shared stop routine is missing'] },
      refusal: `refusing to snapshot: the shared checkout stop routine (packages/installer/lib/cutover/checkout-helpers.js) is missing, so the legacy checkout's workers cannot be proven stopped; reinstall the migrator`,
    };
  }
  if (!root) {
    if (sandbox) return { checkout: { root: null, stopped: null, skipped: 'no --legacy-source: nothing listed' }, refusal: null };
    return {
      checkout: { root: null, stopped: false, reasons: ['no legacy checkout named'] },
      refusal: 'refusing to snapshot: no --legacy-source names the legacy checkout, so its worker processes (session-host pools, the MCP gateway) cannot be stopped or proven stopped; pass --legacy-source <checkout> and run --apply again',
    };
  }
  const ctx = checkoutSeams(checkoutCtx, portOpen);
  if (sandbox) ctx.dryRun = true;
  // The widened target set includes the legacy HOME (the migrator's `--from`); a caller that names it on
  // its checkout ctx (the switch does, through `switchSeams`) gets the same stop the switch makes.
  const legacyHome = home || (typeof ctx.home === 'string' ? ctx.home : null);
  const record = await stopCheckout(ctx, root, { port: Number.isInteger(port) ? port : null, home: legacyHome });
  if (sandbox) return { checkout: { ...record, sandbox: true }, refusal: null };
  if (record.stopped === true) return { checkout: record, refusal: null };
  const reasons = record.reasons && record.reasons.length ? record.reasons.join('; ') : 'the routine did not report it stopped';
  return { checkout: record, refusal: `refusing to snapshot: the legacy checkout ${root} is not stopped: ${reasons}; stop them (a shell you started is yours to close) and run --apply again` };
}

module.exports = { stopLegacyCheckout, loadStopCheckout, checkoutSeams };
